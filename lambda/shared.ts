import { randomInt } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyResultV2 } from 'aws-lambda';

// Created once per Lambda container and reused across invocations (warm starts).
export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export const TABLE_NAME = process.env.TABLE_NAME ?? 'links';

export interface LinkItem {
  code: string;
  url: string;
  clicks: number;
  createdAt: string;
  /** Unix seconds. DynamoDB TTL deletes the item automatically after this. */
  expiresAt?: number;
}

const ALPHABET = '0123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ'; // no l/I/O look-alikes

/** 7 random base-58 characters: 58^7 ≈ 2.2 trillion codes. Uses crypto, not Math.random. */
export function generateCode(length = 7): string {
  let code = '';
  for (let i = 0; i < length; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export function json(statusCode: number, body: unknown, headers: Record<string, string> = {}): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

export const isExpired = (item: LinkItem, nowSeconds = Math.floor(Date.now() / 1000)) =>
  item.expiresAt !== undefined && item.expiresAt <= nowSeconds;

/** Only http(s) URLs, so the service can't be used to redirect to javascript: or data: URLs. */
export function validateUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export const RESERVED_CODES = new Set(['links', 'health', 'api', 'admin']);
export const ALIAS_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
