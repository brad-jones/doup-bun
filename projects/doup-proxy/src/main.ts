import "reflect-metadata";
import * as rpc from "vscode-jsonrpc/node";
import { serve } from "./rpc.ts";

// stdout carries JSON-RPC, so anything else this process has to say goes to stderr.
console.log = console.info = console.warn = console.error;

const { closed } = serve({
  reader: new rpc.StreamMessageReader(process.stdin),
  writer: new rpc.StreamMessageWriter(process.stdout),
});
await closed;
process.exit(0);
