export interface RouteResponse {
  readonly status: number;
  readonly body: Readonly<Record<string, string>>;
}

export const APP_VERSION = '0.2.0';

export function handleHealth(): RouteResponse {
  return { status: 200, body: { status: 'ok' } };
}

export function handleVersion(): RouteResponse {
  return { status: 200, body: { version: APP_VERSION } };
}
