export interface RouteResponse {
  readonly status: number;
  readonly body: Readonly<Record<string, string>>;
}

export function handleHealth(): RouteResponse {
  return { status: 200, body: { status: 'ok' } };
}
