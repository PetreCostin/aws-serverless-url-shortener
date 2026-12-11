# Serverless URL Shortener on AWS

![CI/CD](https://github.com/PetreCostin/aws-serverless-url-shortener/actions/workflows/ci-cd.yml/badge.svg)

A URL shortener built on **API Gateway (HTTP API), Lambda (Node.js 22, ARM64) and DynamoDB**. All infrastructure is defined in **AWS CDK (TypeScript)** and deployed by **GitHub Actions using OIDC**, so no AWS keys are stored anywhere.

```
client ──► API Gateway HTTP API ──► Lambda: create    ──► DynamoDB (PutItem, conditional)
             throttling 50 rps  ├─► Lambda: redirect  ──► DynamoDB (UpdateItem, atomic ADD)
                                └─► Lambda: stats     ──► DynamoDB (GetItem)
                                     X-Ray tracing, CloudWatch error alarms
```

## API

| Method | Path | Description |
| --- | --- | --- |
| POST | `/links` | `{"url": "https://...", "alias"?: "my-cv", "ttlDays"?: 30}` → `201` with `shortUrl` |
| GET | `/{code}` | `302` redirect, counts the click |
| GET | `/links/{code}/stats` | Clicks, creation date, expiry |

## Design decisions

- **One DynamoDB request per redirect.** `UpdateItem` with `ADD clicks :one` and `ReturnValues: ALL_NEW` counts the click and reads the URL atomically. A condition skips missing and expired links.
- **No overwrites.** Creating a link uses `attribute_not_exists(code)`. Random-code collisions are retried, and a taken custom alias returns `409`.
- **Codes from `crypto.randomInt`** over a 58-character alphabet without look-alike characters (0/O, 1/l/I). 7 characters ≈ 2.2 trillion combinations.
- **Expiry with DynamoDB TTL.** Expired items are deleted automatically for free. Reads also check expiry, because TTL deletion can lag.
- **302, not 301.** Browsers cache 301 redirects, so repeat clicks wouldn't be counted.
- **Security:** only `http(s)` targets are allowed (no `javascript:` or `data:` redirects), reserved words can't be aliases, and API throttling limits abuse.
- **Least-privilege IAM:** create can only `PutItem`, redirect can only `UpdateItem`, stats can only read. Tests check this.
- **Cost:** on-demand DynamoDB, ARM64 Lambdas and the HTTP API (cheaper than REST APIs) cost about €0 when idle.
- **Stages:** `prod` keeps the table and turns on point-in-time recovery. `dev` cleans up completely on `cdk destroy`.

## Project structure

```
bin/app.ts                    CDK app (stage from context or env)
lib/url-shortener-stack.ts    table, functions, API, IAM, alarms
lambda/                       create.ts, redirect.ts, stats.ts, shared.ts
tests/
  handlers.test.ts            Lambda logic with a mocked DynamoDB (aws-sdk-client-mock)
  stack.test.ts               CloudFormation assertions: TTL, routes, IAM, alarms
.github/workflows/ci-cd.yml   test → synth → deploy (OIDC) → live smoke test
```

## Deploy

```bash
npm install
npm test
npx cdk bootstrap          # once per AWS account/region
npx cdk deploy             # dev stage
npx cdk deploy -c stage=prod
```

### Continuous deployment with GitHub Actions

1. Create an IAM role that trusts GitHub's OIDC provider for this repository ([AWS guide](https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services)).
2. Add a repository variable `AWS_DEPLOY_ROLE_ARN` (and optionally `AWS_REGION`).
3. Every push to `main` runs the tests, deploys, then creates and follows a real short link to check the deployment.

Until the variable is set, the pipeline still runs tests and `cdk synth` on every push.

## License

MIT
