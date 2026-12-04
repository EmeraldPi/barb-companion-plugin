export type TargetKind = 'alert' | 'liveactivity';
export type Environment = 'sandbox' | 'production';

export interface Alert {
  title: string;
  subtitle?: string;
  body: string;
}

export interface PushData {
  v: 1;
  type: string;
  rid: string;
  sessionKey?: string;
  agentId?: string;
  approvalId?: string;
  requestId?: string;
  [field: string]: unknown;
}

export interface HealthResponse {
  ok: true;
  contract: ['v1'];
  version: string;
}

export interface RegisterRequest {
  token: string;
  kind: TargetKind;
  environment: Environment;
  topic: string;
}

export interface RelayErrorResponse {
  ok: false;
  error: RelayErrorCode;
}

export type RegisterResponse =
  | { ok: true; sendKey: string }
  | RelayErrorResponse;

interface AuthenticatedTarget {
  token: string;
  sendKey: string;
  environment: Environment;
  topic: string;
}

export interface SendRequest extends AuthenticatedTarget {
  alert?: Alert;
  data: PushData;
  threadId?: string;
  collapseId?: string;
  interruptionLevel?: string;
  silent?: true;
}

export type ActivityEvent = 'start' | 'update' | 'end';

export interface ActivityRequest extends AuthenticatedTarget {
  event: ActivityEvent;
  contentState: Record<string, unknown>;
  attributesType?: string;
  attributes?: Record<string, unknown>;
  alert?: Alert;
  staleDate?: number;
  dismissalDate?: number;
}

export interface ApnsResponse {
  ok: boolean;
  apnsStatus: number;
  reason?: string;
  apnsId?: string;
  retryAfter?: string;
}

export type RelayErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'invalid_send_key'
  | 'topic_not_allowed'
  | 'payload_too_large'
  | 'rate_limited'
  | 'apns_unavailable';

export type SendResponse = ApnsResponse | RelayErrorResponse;
export type ActivityResponse = ApnsResponse | RelayErrorResponse;

export interface ApnsPayload {
  aps: Record<string, unknown>;
  [field: string]: unknown;
}

export type PluginClass =
  | 'ok'
  | 'bug'
  | 'relay-fault'
  | 'token-dead'
  | 're-key'
  | 'throttled'
  | 'transient';

export interface FixtureConfig {
  registerSecret?: string;
  prevSecret?: string;
}

export interface FixtureRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown | null;
}

export type ApnsMock =
  | null
  | {
      status: number;
      reason?: string;
      apnsId?: string;
      retryAfter?: string;
    }
  | { unreachable: true };

export interface FixtureStep {
  request: FixtureRequest;
  apnsMock?: ApnsMock;
  edge?: 'rate_limited';
  response: {
    status: number;
    body: unknown;
  };
  pluginClass: PluginClass;
}

export interface RequestFixture extends FixtureStep {
  name: string;
  config?: FixtureConfig;
  supersededBy?: string;
}

export interface SequenceFixture {
  name: string;
  config?: FixtureConfig;
  steps: FixtureStep[];
  supersededBy?: string;
}

export function buildApnsPayload(
  request: SendRequest | ActivityRequest,
  nowSeconds: number,
): ApnsPayload {
  if ('event' in request) {
    const aps: Record<string, unknown> = {
      timestamp: nowSeconds,
      event: request.event,
      'content-state': request.contentState,
    };

    if (request.attributesType !== undefined) {
      aps['attributes-type'] = request.attributesType;
    }
    if (request.attributes !== undefined) {
      aps.attributes = request.attributes;
    }
    if (request.alert !== undefined) {
      aps.alert = request.alert;
    }
    if (request.staleDate !== undefined) {
      aps['stale-date'] = request.staleDate;
    }
    if (request.dismissalDate !== undefined) {
      aps['dismissal-date'] = request.dismissalDate;
    }

    return { aps };
  }

  if (request.silent === true) {
    return {
      ...request.data,
      aps: { 'content-available': 1 },
    };
  }

  const aps = {
    ...(request.alert === undefined ? {} : { alert: request.alert, sound: 'default' }),
    ...(request.threadId === undefined ? {} : { 'thread-id': request.threadId }),
    ...(request.interruptionLevel === undefined
      ? {}
      : { 'interruption-level': request.interruptionLevel }),
  };

  return {
    ...request.data,
    aps,
  };
}

export async function tokenSha256(tokenHex: string): Promise<string> {
  const bytes = new TextEncoder().encode(tokenHex.toLowerCase());
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
