/**
 * SMEazy POS — Members' Loyalty & NTAG 21x RFID Points Wallet Module
 *
 * Strictly isolated from core offline POS flows and Supabase full-system sync.
 * Gated behind `ENABLE_MEMBERS_PROGRAM=false` by default.
 */

export {
  MembersProgramDisabledError,
  assertMembersProgramEnabled,
  clearMembersRuntimeConfig,
  isMembersProgramEnabled,
  loadMembersProgramConfig,
  loadMembersRuntimeOverride,
  saveMembersRuntimeConfig,
} from './config.ts';
export type {
  MembersBridgeMode,
  MembersCloudProvider,
  MembersProgramConfig,
  MembersRuntimeOverride,
} from './config.ts';

export { MembersApiClient, MembersApiError } from './apiClient.ts';
export type { MembersApiClientOptions, PosStaffIdentity } from './apiClient.ts';

export {
  SmeazyPosLoyaltyAdapter,
  createHttpSmeazyPosTransport,
} from './posLoyaltyAdapter.ts';
export type {
  SmeazyCheckoutResultDto,
  SmeazyOrderDto,
  SmeazyOrderItemDto,
  SmeazyPosLoyaltyAdapterOptions,
  SmeazyPosTransport,
} from './posLoyaltyAdapter.ts';

export {
  NTAG21X_MIRROR_PLACEHOLDER,
  NTAG21X_SPECS,
  buildNtag21xWritePlan,
  decodeNdefUriFromType2Memory,
  formatMifareTapPayload,
  identifyNtag21xFromVersion,
  normalizeCardUid,
  parseMemberCardTapPayload,
  parseNtag21xTapPayload,
} from './ntag21x.ts';
export type {
  MemberCardChipType,
  MifareBlock4WritePlan,
  Ntag21xChipType,
  Ntag21xMemorySpec,
  Ntag21xPageWrite,
  Ntag21xWritePlan,
  ParsedMemberCardTap,
  ParsedMifareTap,
  ParsedNtag21xTap,
} from './ntag21x.ts';

export {
  cancelNfcOperation,
  detectNfcCapabilities,
  getPn532PortOverride,
  getPn532ReaderStatus,
  isDesktopTauriRuntime,
  provisionMifareCardBlock4,
  readMemberCard,
  readNtag21xCard,
  registerTauriInvoke,
  setPn532PortOverride,
  writeNtag21xCard,
} from './nfcBridge.ts';
export type {
  NfcBridgeDriver,
  NfcCapabilities,
  NfcCardReadEvent,
  NfcCardWriteResult,
  Pn532ReaderStatus,
  SerialPortSummary,
} from './nfcBridge.ts';

export type {
  ActiveOrderLineItem,
  ActiveOrderSnapshot,
  ApplyMemberDiscountAndTenderParams,
  ApplyMemberDiscountAndTenderResult,
  ApproveManualTopUpResponse,
  ApproveMemberRequestResponse,
  DirectManualTopUpRequest,
  DirectManualTopUpResponse,
  FreezeLostCardRequest,
  FreezeLostCardResponse,
  ListManualTopUpRequestsResponse,
  ListMemberRequestsResponse,
  ListMembersResponse,
  ListMyManualTopUpRequestsResponse,
  ManualBridgeInstruction,
  ManualPaymentMethod,
  ManualTopUpRequestDto,
  MemberCardSummary,
  MemberLedgerEntry,
  MemberLedgerResponse,
  MemberProfileSummary,
  MemberRegistrationRequestSummary,
  MembersProgramSettingsDto,
  PosLoyaltyAdapter,
  PosQuoteLineItem,
  PosQuoteRequest,
  PosQuoteResponse,
  PosRedeemRequest,
  PosRedeemResponse,
  ProvisionCardRequest,
  ProvisionCardResponse,
  RegisterMemberRequest,
  RegisterMemberResponse,
  RevokeCardRequest,
  SetMemberPinRequest,
  SubmitManualTopUpRequest,
  WalletTopUpRequest,
  WalletTopUpResponse,
} from './types.ts';
