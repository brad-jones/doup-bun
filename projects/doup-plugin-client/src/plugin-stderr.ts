import { getLogger } from "@logtape/logtape";

const PROTOCOL_ERROR = "doup plugin: protocol error:";
const CONNECTION_CLOSED = "doup plugin: connection closed";

/**
 * Routes a line a plugin wrote to stderr to LogTape, under `["doup", "plugin"]`: its notice that the connection
 * closed at `debug` & its protocol errors at `error`. Anything else is the plugin's own output, `passthrough` gets it.
 */
export function pluginStderr(image: string, passthrough: (line: string) => void): (line: string) => void {
  const log = getLogger(["doup", "plugin"]);
  return (line) => {
    if (line.startsWith(PROTOCOL_ERROR)) {
      log.error("plugin protocol error: {message}", { image, message: line.slice(PROTOCOL_ERROR.length).trim() });
    } else if (line.startsWith(CONNECTION_CLOSED)) {
      log.debug("plugin connection closed", { image });
    } else {
      passthrough(line);
    }
  };
}
