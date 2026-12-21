import { Context, Effect, Layer } from "effect";

export class RequestCors extends Context.Service<
  RequestCors,
  {
    readonly setAllowedOrigin: (origin: string) => Effect.Effect<void>;
  }
>()("respondkit/RequestCors") {
  static layer(onOrigin?: (origin: string) => void) {
    return Layer.succeed(RequestCors, {
      setAllowedOrigin: (origin) =>
        Effect.sync(() => {
          onOrigin?.(origin);
        }),
    });
  }
}
