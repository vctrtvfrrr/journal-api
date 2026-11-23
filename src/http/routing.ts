export function allowedMethods(routes: Record<string, object>, pathname: string) {
  for (const [path, handlers] of Object.entries(routes)) {
    const pattern = new RegExp(`^${path.replaceAll(/:[^/]+/g, "[^/]+")}$`);
    if (pattern.test(pathname)) return Object.keys(handlers);
  }
}
