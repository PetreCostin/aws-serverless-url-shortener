import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { TABLE_NAME, ddb, isExpired, json, type LinkItem } from './shared.js';

/** GET /links/{code}/stats */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const code = event.pathParameters?.code;
  if (!code) return json(400, { error: 'Missing code' });

  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { code } }));
  const item = Item as LinkItem | undefined;
  if (!item || isExpired(item)) return json(404, { error: 'This link does not exist or has expired' });

  return json(200, {
    code: item.code,
    url: item.url,
    clicks: item.clicks,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt ? new Date(item.expiresAt * 1000).toISOString() : null,
  });
}
