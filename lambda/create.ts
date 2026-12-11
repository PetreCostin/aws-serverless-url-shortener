import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { ALIAS_PATTERN, RESERVED_CODES, TABLE_NAME, ddb, generateCode, json, validateUrl, type LinkItem } from './shared.js';

/** POST /links  { "url": "...", "alias"?: "my-link", "ttlDays"?: 30 } */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  let body: Record<string, unknown>;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : (event.body ?? '');
    body = JSON.parse(raw || '{}');
  } catch {
    return json(400, { error: 'Body must be valid JSON' });
  }

  const url = validateUrl(body.url);
  if (!url) return json(400, { error: 'url must be a valid http(s) URL of at most 2048 characters' });

  const alias = body.alias;
  if (alias !== undefined && (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias) || RESERVED_CODES.has(alias))) {
    return json(400, { error: 'alias must be 3-32 letters, digits, "-" or "_" and not a reserved word' });
  }

  const ttlDays = body.ttlDays;
  if (ttlDays !== undefined && (!Number.isInteger(ttlDays) || (ttlDays as number) < 1 || (ttlDays as number) > 365)) {
    return json(400, { error: 'ttlDays must be an integer between 1 and 365' });
  }

  const now = new Date();
  const expiresAt = ttlDays ? Math.floor(now.getTime() / 1000) + (ttlDays as number) * 86_400 : undefined;

  // Random codes can collide (very rarely), so retry a few times. The condition
  // makes the write atomic: an existing link is never overwritten.
  const attempts = alias ? 1 : 3;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const item: LinkItem = {
      code: (alias as string | undefined) ?? generateCode(),
      url,
      clicks: 0,
      createdAt: now.toISOString(),
      expiresAt,
    };
    try {
      await ddb.send(
        new PutCommand({ TableName: TABLE_NAME, Item: item, ConditionExpression: 'attribute_not_exists(code)' }),
      );
      const base = `https://${event.requestContext.domainName}`;
      return json(201, { ...item, shortUrl: `${base}/${item.code}` }, { location: `${base}/links/${item.code}/stats` });
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
      if (alias) return json(409, { error: `The alias "${alias}" is already taken` });
    }
  }
  return json(503, { error: 'Could not generate a unique code, please retry' });
}
