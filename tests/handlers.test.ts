import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler as create } from '../lambda/create.js';
import { handler as redirect } from '../lambda/redirect.js';
import { generateCode, validateUrl } from '../lambda/shared.js';
import { handler as stats } from '../lambda/stats.js';

const ddbMock = mockClient(DynamoDBDocumentClient);
beforeEach(() => ddbMock.reset());

const event = (overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 =>
  ({
    body: undefined,
    isBase64Encoded: false,
    pathParameters: {},
    requestContext: { domainName: 'abc.execute-api.eu-central-1.amazonaws.com' },
    ...overrides,
  }) as APIGatewayProxyEventV2;

const call = async (fn: typeof create, e: APIGatewayProxyEventV2) => {
  const res = (await fn(e)) as APIGatewayProxyStructuredResultV2;
  return { ...res, json: res.body ? JSON.parse(res.body) : undefined };
};

const conditionFailed = () => new ConditionalCheckFailedException({ message: 'failed', $metadata: {} });

describe('shared helpers', () => {
  it('generates 7-character codes without look-alike characters', () => {
    const codes = new Set(Array.from({ length: 1000 }, () => generateCode()));
    expect(codes.size).toBe(1000);
    for (const code of codes) expect(code).toMatch(/^[0-9a-km-zA-HJ-NP-Z]{7}$/);
  });

  it('accepts only http(s) URLs', () => {
    expect(validateUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(validateUrl('javascript:alert(1)')).toBeNull();
    expect(validateUrl('data:text/html,hi')).toBeNull();
    expect(validateUrl('not a url')).toBeNull();
    expect(validateUrl('https://x.com/' + 'a'.repeat(3000))).toBeNull();
  });
});

describe('POST /links', () => {
  it('creates a short link with a conditional write', async () => {
    ddbMock.on(PutCommand).resolves({});
    const res = await call(create, event({ body: JSON.stringify({ url: 'https://github.com/PetreCostin' }) }));

    expect(res.statusCode).toBe(201);
    expect(res.json.shortUrl).toMatch(/^https:\/\/abc\.execute-api.*\/[A-Za-z0-9]{7}$/);
    const input = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
    expect(input.ConditionExpression).toBe('attribute_not_exists(code)');
    expect(input.Item).toMatchObject({ url: 'https://github.com/PetreCostin', clicks: 0 });
  });

  it('retries when a random code collides', async () => {
    ddbMock.on(PutCommand).rejectsOnce(conditionFailed()).resolves({});
    const res = await call(create, event({ body: JSON.stringify({ url: 'https://a.ro' }) }));
    expect(res.statusCode).toBe(201);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(2);
  });

  it('returns 409 when a custom alias is taken', async () => {
    ddbMock.on(PutCommand).rejects(conditionFailed());
    const res = await call(create, event({ body: JSON.stringify({ url: 'https://a.ro', alias: 'my-cv' }) }));
    expect(res.statusCode).toBe(409);
  });

  it('sets an expiry for DynamoDB TTL', async () => {
    ddbMock.on(PutCommand).resolves({});
    const before = Math.floor(Date.now() / 1000);
    await call(create, event({ body: JSON.stringify({ url: 'https://a.ro', ttlDays: 7 }) }));
    const expiresAt = ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item!.expiresAt as number;
    expect(expiresAt - before).toBeGreaterThanOrEqual(7 * 86_400);
    expect(expiresAt - before).toBeLessThan(7 * 86_400 + 5);
  });

  it.each([
    ['invalid JSON', '{nope'],
    ['missing url', '{}'],
    ['unsafe url', JSON.stringify({ url: 'javascript:alert(1)' })],
    ['bad alias', JSON.stringify({ url: 'https://a.ro', alias: 'a b' })],
    ['reserved alias', JSON.stringify({ url: 'https://a.ro', alias: 'links' })],
    ['bad ttl', JSON.stringify({ url: 'https://a.ro', ttlDays: 1000 })],
  ])('rejects %s with 400', async (_name, body) => {
    const res = await call(create, event({ body }));
    expect(res.statusCode).toBe(400);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('accepts base64-encoded bodies', async () => {
    ddbMock.on(PutCommand).resolves({});
    const body = Buffer.from(JSON.stringify({ url: 'https://a.ro' })).toString('base64');
    expect((await call(create, event({ body, isBase64Encoded: true }))).statusCode).toBe(201);
  });
});

describe('GET /{code}', () => {
  it('redirects with 302 and counts the click in one atomic update', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { code: 'abc1234', url: 'https://github.com', clicks: 3 } });
    const res = await call(redirect, event({ pathParameters: { code: 'abc1234' } }));

    expect(res.statusCode).toBe(302);
    expect(res.headers?.location).toBe('https://github.com');
    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).toBe('ADD clicks :one');
    expect(input.ConditionExpression).toContain('expiresAt > :now');
  });

  it('returns 404 for unknown or expired links', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionFailed());
    const res = await call(redirect, event({ pathParameters: { code: 'nope123' } }));
    expect(res.statusCode).toBe(404);
  });

  it('lets unexpected errors surface (to Lambda error metrics and alarms)', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('throttled'));
    await expect(redirect(event({ pathParameters: { code: 'x' } }))).rejects.toThrow('throttled');
  });
});

describe('GET /links/{code}/stats', () => {
  it('returns click statistics', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { code: 'abc1234', url: 'https://a.ro', clicks: 42, createdAt: '2026-12-01T00:00:00.000Z' },
    });
    const res = await call(stats, event({ pathParameters: { code: 'abc1234' } }));
    expect(res.json).toEqual({
      code: 'abc1234',
      url: 'https://a.ro',
      clicks: 42,
      createdAt: '2026-12-01T00:00:00.000Z',
      expiresAt: null,
    });
  });

  it('hides expired links even before TTL deletes them', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { code: 'old', url: 'https://a.ro', clicks: 1, createdAt: '', expiresAt: 1 } });
    expect((await call(stats, event({ pathParameters: { code: 'old' } }))).statusCode).toBe(404);
  });
});
