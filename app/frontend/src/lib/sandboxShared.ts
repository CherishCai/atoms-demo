export const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export function apiBaseFromEndpoint(endpoint: string): string {
  return endpoint.replace(/\/ag-ui\/?$/, '');
}
