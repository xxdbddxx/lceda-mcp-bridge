import { randomUUID } from 'node:crypto';
import { review } from './review.mjs';

// One baseline per stdio process. A superseded handle cannot silently change scope.
export function reviewSession(readBoard) {
  let baseline;
  return {
    async capture({ documentUuid, allowedNets = [] }) {
      const board = await readBoard(documentUuid);
      review(board, board, allowedNets);
      const handle = randomUUID();
      baseline = { handle, documentUuid, allowedNets: [...allowedNets], board };
      return { handle, documentUuid, allowedNets, lines: board.lines.length, vias: board.vias.length };
    },
    async compare({ documentUuid, handle }) {
      const saved = baseline;
      if (!saved || saved.handle !== handle || saved.documentUuid !== documentUuid)
        throw Error('Missing, superseded or mismatched PCB baseline');
      const board = await readBoard(documentUuid);
      if (saved !== baseline) throw Error('PCB baseline replaced during comparison');
      return review(saved.board, board, saved.allowedNets);
    },
  };
}
