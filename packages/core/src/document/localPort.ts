import { serveDocument } from './server.js';
import type { FromDocument, OpenDocumentPort, ToDocument } from './protocol.js';

/**
 * 作業スレッドを立てず、同じスレッドの中で同じ受け付けにつなぐ。**テスト用**
 * （テストは TypeScript のまま動くので、束ねた入口のファイルが無い）。値は本物と同じく複製して渡す。
 */
export const localDocuments: OpenDocumentPort = () => {
  let toServer: (message: ToDocument) => void = () => undefined;
  let toClient: (message: FromDocument) => void = () => undefined;
  let open = true;
  serveDocument({
    post: (message) => {
      const copy = structuredClone(message);
      setImmediate(() => {
        if (open) toClient(copy);
      });
    },
    onMessage: (listener) => (toServer = listener),
  });
  return {
    post: (message) => {
      const copy = structuredClone(message);
      setImmediate(() => {
        if (open) toServer(copy);
      });
    },
    onMessage: (listener) => (toClient = listener),
    onExit: () => undefined,
    terminate: () => {
      open = false;
      return Promise.resolve();
    },
  };
};
