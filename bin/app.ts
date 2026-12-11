import { App, Tags } from 'aws-cdk-lib';
import { UrlShortenerStack } from '../lib/url-shortener-stack.js';

const app = new App();
const stage = (app.node.tryGetContext('stage') ?? process.env.STAGE ?? 'dev') as 'dev' | 'prod';

const stack = new UrlShortenerStack(app, `UrlShortener-${stage}`, {
  stage,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'eu-central-1' },
});

Tags.of(stack).add('project', 'url-shortener');
Tags.of(stack).add('stage', stage);
