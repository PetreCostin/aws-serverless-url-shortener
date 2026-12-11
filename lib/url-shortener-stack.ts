import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnStage, CorsHttpMethod, HttpApi, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, Runtime, Tracing } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

export interface UrlShortenerStackProps extends StackProps {
  /** prod keeps the table when the stack is deleted. Other stages clean up completely. */
  stage: 'dev' | 'prod';
}

export class UrlShortenerStack extends Stack {
  constructor(scope: Construct, id: string, props: UrlShortenerStackProps) {
    super(scope, id, props);
    const isProd = props.stage === 'prod';

    const table = new Table(this, 'Links', {
      partitionKey: { name: 'code', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST, // pay per request: costs nothing when idle
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: isProd },
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    const makeFunction = (name: string) =>
      new NodejsFunction(this, `${name}Function`, {
        entry: fileURLToPath(new URL(`../lambda/${name.toLowerCase()}.ts`, import.meta.url)),
        handler: 'handler',
        runtime: Runtime.NODEJS_22_X,
        architecture: Architecture.ARM_64, // Graviton: cheaper and faster
        memorySize: 256,
        timeout: Duration.seconds(5),
        tracing: Tracing.ACTIVE,
        logGroup: new LogGroup(this, `${name}Logs`, {
          retention: RetentionDays.TWO_WEEKS,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
        environment: { TABLE_NAME: table.tableName, NODE_OPTIONS: '--enable-source-maps' },
        bundling: { minify: true, sourceMap: true },
      });

    const createFn = makeFunction('Create');
    const redirectFn = makeFunction('Redirect');
    const statsFn = makeFunction('Stats');

    // Least privilege: each function gets exactly the access it needs.
    table.grant(createFn, 'dynamodb:PutItem');
    table.grant(redirectFn, 'dynamodb:UpdateItem');
    table.grantReadData(statsFn);

    const api = new HttpApi(this, 'Api', {
      description: `URL shortener (${props.stage})`,
      corsPreflight: { allowOrigins: ['*'], allowMethods: [CorsHttpMethod.GET, CorsHttpMethod.POST], allowHeaders: ['content-type'] },
    });
    api.addRoutes({ path: '/links', methods: [HttpMethod.POST], integration: new HttpLambdaIntegration('CreateInt', createFn) });
    api.addRoutes({ path: '/links/{code}/stats', methods: [HttpMethod.GET], integration: new HttpLambdaIntegration('StatsInt', statsFn) });
    api.addRoutes({ path: '/{code}', methods: [HttpMethod.GET], integration: new HttpLambdaIntegration('RedirectInt', redirectFn) });

    // Protect against abuse and runaway costs.
    const stage = api.defaultStage!.node.defaultChild as CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 100, throttlingRateLimit: 50 };

    for (const [name, fn] of Object.entries({ Create: createFn, Redirect: redirectFn, Stats: statsFn })) {
      new Alarm(this, `${name}Errors`, {
        metric: fn.metricErrors({ period: Duration.minutes(5) }),
        threshold: 5,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
        alarmDescription: `${name} Lambda is failing`,
      });
    }

    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
