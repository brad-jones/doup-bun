import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { SessionSpec } from "../index.ts";
import { OidcToken } from "./oidc.ts";
import { Policy } from "./policy.ts";
import { normalizeIp, parseRule } from "./rules.ts";
import type { SecretSource } from "./secrets.ts";

/** Asks the host for an OIDC ID token, on behalf of a session. */
export type IdTokenRequester = (sessionId: string, audience: string) => Promise<string>;

/** The plugin behind one network, every connection to the proxy's address on that network belongs to it. */
export class Session {
  readonly policy: Policy;
  readonly secrets: SecretSource[];
  /** Real values that have been resolved so far, to their placeholders, to scrub from responses. */
  readonly reals = new Map<string, string>();
  /** The connections of the session's plugin, dropped when it is closed. */
  readonly sockets = new Set<Socket>();
  readonly agents = {
    http: new http.Agent({ keepAlive: true }),
    https: new https.Agent({ keepAlive: true }),
  };

  constructor(readonly params: SessionSpec, idToken: IdTokenRequester) {
    this.policy = new Policy(params.allow.map(parseRule), params.deny.map(parseRule));
    this.secrets = params.secrets.map((secret) => {
      const resolve = "value" in secret ? async () => secret.value : (() => {
        const token = new OidcToken(secret.oidc, (audience) => idToken(params.id, audience));
        return () => token.get();
      })();
      return {
        name: secret.name,
        placeholder: secret.placeholder,
        hosts: secret.hosts.map(parseRule),
        value: async () => {
          const value = await resolve();
          this.reals.set(value, secret.placeholder);
          return value;
        },
      };
    });
  }

  get id(): string {
    return this.params.id;
  }

  get cache(): boolean {
    return this.params.cache;
  }

  /** Tracks a connection from the plugin until it is closed. */
  track(socket: Socket) {
    if (this.sockets.has(socket)) return;
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  close() {
    for (const socket of this.sockets) socket.destroy();
    this.agents.http.destroy();
    this.agents.https.destroy();
  }
}

export class SessionRegistry {
  readonly #byId = new Map<string, Session>();
  readonly #byAddress = new Map<string, Session>();

  open(params: SessionSpec, idToken: IdTokenRequester): Session {
    const address = normalizeIp(params.localAddress);
    if (this.#byId.has(params.id)) throw new Error(`session ${params.id} is already open`);
    if (this.#byAddress.has(address)) throw new Error(`a session is already open on ${address}`);
    const session = new Session(params, idToken);
    this.#byId.set(params.id, session);
    this.#byAddress.set(address, session);
    return session;
  }

  /** Closes the session, connections that are still open are refused from then on. */
  close(id: string): boolean {
    const session = this.#byId.get(id);
    if (!session) return false;
    this.#byId.delete(id);
    this.#byAddress.delete(normalizeIp(session.params.localAddress));
    session.close();
    return true;
  }

  get(id: string): Session | undefined {
    return this.#byId.get(id);
  }

  /** The session a connection belongs to, by the address of the proxy it was accepted on. */
  byLocalAddress(address: string | undefined): Session | undefined {
    return address === undefined ? undefined : this.#byAddress.get(normalizeIp(address));
  }

  closeAll() {
    for (const id of [...this.#byId.keys()]) this.close(id);
  }
}
