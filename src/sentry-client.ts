import * as Sentry from "@sentry/react-native";

/** `true` once some `Sentry.init` has bound a client in this JS context. */
export function sentryUp(): boolean {
  return Sentry.getClient() !== undefined;
}
