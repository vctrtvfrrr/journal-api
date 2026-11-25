export type Handler = (
  request: Bun.BunRequest<any>,
  server: Bun.Server<undefined>,
) => Response | Promise<Response>;

export type Routes = Record<string, Record<string, Handler>>;

export function mapHandlers<R extends Routes>(routes: R, wrap: (handle: Handler) => Handler): R {
  return Object.fromEntries(
    Object.entries(routes).map(([path, handlers]) => [
      path,
      Object.fromEntries(
        Object.entries(handlers).map(([method, handle]) => [method, wrap(handle)]),
      ),
    ]),
  ) as R;
}

export function allowedMethods(routes: Record<string, object>, pathname: string) {
  for (const [path, handlers] of Object.entries(routes)) {
    const pattern = new RegExp(`^${path.replaceAll(/:[^/]+/g, "[^/]+")}$`);
    if (pattern.test(pathname)) return Object.keys(handlers);
  }
}
