import { Context, Effect, Layer } from "effect";

import type { Env, OutgoingEmailMessage } from "../../env";
import { EmailError } from "../errors";

export class EmailSender extends Context.Service<
  EmailSender,
  {
    readonly isConfigured: boolean;
    readonly send: (
      message: OutgoingEmailMessage,
    ) => Effect.Effect<{ readonly messageId: string }, EmailError>;
  }
>()("respondkit/EmailSender") {
  static layer(binding: Env["EMAIL"]) {
    return Layer.succeed(EmailSender, {
      isConfigured: binding !== undefined,
      send: (message) => {
        if (binding === undefined) {
          return Effect.fail(
            new EmailError({
              operation: "email.send",
              cause: "Email binding is not configured",
            }),
          );
        }
        return Effect.tryPromise({
          try: () => binding.send(message),
          catch: (cause) => new EmailError({ operation: "email.send", cause }),
        });
      },
    });
  }
}
