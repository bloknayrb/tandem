// Express 5 doesn't ship @types/express and its bundled index.d.ts depends on
// express-serve-static-core (not installed). This minimal ambient declaration
// covers only the subset we actually use: app factory, JSON body parser, and
// the core request/response/middleware shapes.
//
// Request extends IncomingMessage and Response extends ServerResponse so our
// types are assignable to the MCP SDK's handleRequest(req, res, body) signature.
declare module "express" {
  import { IncomingMessage, ServerResponse } from "http";

  interface Request extends IncomingMessage {
    body: unknown;
    params: Record<string, string>;
    query: Record<string, unknown>; // Express-parsed query string (strings/arrays/objects)
    method: string; // narrows IncomingMessage's string | undefined
    path: string; // Express-only (IncomingMessage has url, not path)
    // Mount-relative routing: under `app.use("/api", mw)`, `path`/`url` are
    // stripped to `/open` and `baseUrl` holds the `/api` the request actually
    // used — case-preserved, so `/API/open` yields `/API`. Anything matching a
    // full path from inside a mounted middleware needs both (#1320).
    baseUrl: string;
    originalUrl: string;
  }

  interface Response extends ServerResponse {
    status(code: number): Response;
    json(body: unknown): void;
    header(name: string, value: string): void;
    sendStatus(code: number): void;
  }

  type NextFunction = (err?: unknown) => void;

  // biome-ignore lint/suspicious/noExplicitAny: Express overloads are too complex to replicate without @types/express
  type RouteHandler = any;

  interface Application {
    use(...args: RouteHandler[]): Application;
    post(path: string, ...handlers: RouteHandler[]): Application;
    get(path: string, ...handlers: RouteHandler[]): Application;
    options(path: string, ...handlers: RouteHandler[]): Application;
    delete(path: string, ...handlers: RouteHandler[]): Application;
    listen(port: number, host: string, callback?: () => void): import("http").Server;
  }

  type Express = Application;

  // A mountable router (`app.use(router)`).
  interface Router {
    (req: Request, res: Response, next: NextFunction): void;
    use(...args: RouteHandler[]): Router;
    use(path: string, ...args: RouteHandler[]): Router;
    get(path: string, ...handlers: RouteHandler[]): Router;
    post(path: string, ...handlers: RouteHandler[]): Router;
    delete(path: string, ...handlers: RouteHandler[]): Router;
  }

  function express(): Application;

  namespace express {
    function json(options?: {
      limit?: string;
      inflate?: boolean;
    }): (req: Request, res: Response, next: NextFunction) => void;
    function raw(options?: {
      type?: string;
      limit?: number;
    }): (req: Request, res: Response, next: NextFunction) => void;
    function Router(): Router;
  }

  export default express;
  export { Application, Express, NextFunction, Request, Response, Router };
}
