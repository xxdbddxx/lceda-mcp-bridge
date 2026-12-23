// Adapt existing extension RPCs without requiring users to reinstall the extension.
export async function bridgeSnapshot(call, documentUuid) {
  if (!documentUuid) throw Error('DOCUMENT_REQUIRED');
  const read = (method, extra = {}) => call(method, { documentUuid, ...extra });
  const check = async () => {
    const { document } = await read('document');
    if (document?.uuid !== documentUuid || document.documentType !== 3) throw Error('PCB_MISMATCH');
    return [document.parentProjectUuid, document.tabId];
  };
  const [project, tab] = await check();
  const board = await read('board_geometry');
  const { pours, fills, regions } = await read('routing_geometry');
  const nets = await read('nets');
  const components = [];
  let total;
  do {
    const page = await read('layout_geometry', { offset: components.length, limit: 20 });
    total ??= page.total;
    if (!Number.isSafeInteger(total) || total < 0 || total !== page.total ||
        page.offset !== components.length || !Array.isArray(page.components) ||
        page.components.length > 20 || components.length + page.components.length > total ||
        (!page.components.length && components.length < total)) throw Error('INVALID_COMPONENT_PAGE');
    components.push(...page.components);
  } while (components.length < total);
  const [current, active] = await check();
  if (current !== project || active !== tab) throw Error('PCB_CHANGED');
  return { documentUuid, board: { ...board, pours, fills, regions }, nets, components };
}
