import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { TABLE_NAME, ddb, json, type LinkItem } from './shared.js';

/**
 * GET /{code} → 302 redirect.
 * One atomic UpdateItem both counts the click and returns the URL, so a
 * redirect costs a single DynamoDB request. The condition skips missing and
 * expired links (TTL deletion can take a while after expiry).
 * 302 instead of 301 because browsers cache 301s, and cached clicks wouldn't be counted.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const code = event.pathParameters?.code;
  if (!code) return json(400, { error: 'Missing code' });

  try {
    const result = await ddb.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { code },
        UpdateExpression: 'ADD clicks :one',
        ConditionExpression: 'attribute_exists(code) AND (attribute_not_exists(expiresAt) OR expiresAt > :now)',
        ExpressionAttributeValues: { ':one': 1, ':now': Math.floor(Date.now() / 1000) },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const item = result.Attributes as LinkItem;
    return { statusCode: 302, headers: { location: item.url, 'cache-control': 'no-store' } };
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') {
      return json(404, { error: 'This link does not exist or has expired' });
    }
    throw err;
  }
}
