export {
  computeFormatBits,
  encodeQrMatrix,
  generateQrSvg,
  type QrErrorCorrectionLevel,
  type QrMatrix,
  type QrSvgOptions,
} from './qr.ts';

export {
  canEditorMutate,
  colorForId,
  detectLanIpv4Addresses,
  generateRoomCode,
  isHostRole,
  normalizeRoomCode,
  RoomManager,
  type ApprovalWaitOutcome,
  type RoomManagerOptions,
} from './roomManager.ts';

export {
  createFallbackHookEngine,
  normalizeHookRequest,
  type FallbackHookEngineDeps,
  type HookEnginePort,
  type HookEvaluationContext,
} from './hookEnginePort.ts';
