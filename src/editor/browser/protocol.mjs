// Operations understood by this version of Editor. The broker must never load
// page scripts or extension APIs. Verify both lists against Foundry at import time
// in the browser-control test, including the order used by the Codex tool.
export const commonOperations = Object.freeze(['capabilities','tabs','inspect','read','fill','click','search','navigate']);
export const tabActions = Object.freeze(['open','activate','close','move','moveRight']);
