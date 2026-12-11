import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { UrlShortenerStack } from '../lib/url-shortener-stack.js';

/** Synthesizes the CloudFormation template without bundling the Lambdas (fast, no Docker). */
function synth(stage: 'dev' | 'prod') {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new UrlShortenerStack(app, `Test-${stage}`, { stage });
  return Template.fromStack(stack);
}

const dev = synth('dev');

describe('infrastructure', () => {
  it('creates an on-demand DynamoDB table with TTL', () => {
    dev.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'code', KeyType: 'HASH' }],
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    });
  });

  it('creates three ARM64 Node.js 22 functions with tracing', () => {
    const functions = dev.findResources('AWS::Lambda::Function', {
      Properties: { Runtime: 'nodejs22.x', Architectures: ['arm64'], TracingConfig: { Mode: 'Active' } },
    });
    expect(Object.keys(functions)).toHaveLength(3);
  });

  it('exposes the three routes on an HTTP API with throttling', () => {
    for (const route of ['POST /links', 'GET /{code}', 'GET /links/{code}/stats']) {
      dev.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: route });
    }
    dev.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: { ThrottlingBurstLimit: 100, ThrottlingRateLimit: 50 },
    });
  });

  it('grants least-privilege IAM permissions', () => {
    const statementsWith = (action: string) =>
      Object.values(dev.findResources('AWS::IAM::Policy')).filter((p) =>
        JSON.stringify(p.Properties.PolicyDocument.Statement).includes(action),
      );
    expect(statementsWith('dynamodb:PutItem')).toHaveLength(1); // only create
    expect(statementsWith('dynamodb:UpdateItem')).toHaveLength(1); // only redirect
    expect(statementsWith('dynamodb:DeleteItem')).toHaveLength(0); // nobody
  });

  it('adds an error alarm per function', () => {
    dev.resourceCountIs('AWS::CloudWatch::Alarm', 3);
  });

  it('keeps production data when the stack is deleted, but not dev data', () => {
    dev.hasResource('AWS::DynamoDB::Table', { DeletionPolicy: 'Delete' });
    const prod = synth('prod');
    prod.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } }),
    });
  });
});
