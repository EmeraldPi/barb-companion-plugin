import { describe, expect, it } from "vitest";
import { classify } from "../src/relay-client.js";
import type { PluginClass } from "../src/wire/v1.js";

describe("relay response classification", () => {
  it.each([
    [200, { ok: true, apnsStatus: 200 }, "ok"],
    [200, { ok: false, apnsStatus: 400, reason: "BadDeviceToken" }, "token-dead"],
    [200, { ok: false, apnsStatus: 400, reason: "DeviceTokenNotForTopic" }, "token-dead"],
    [200, { ok: false, apnsStatus: 410, reason: "Unregistered" }, "token-dead"],
    [200, { ok: false, apnsStatus: 400, reason: "PayloadTooLarge" }, "bug"],
    [200, { ok: false, apnsStatus: 400, reason: "UnexpectedReason" }, "bug"],
    [413, { ok: false, error: "payload_too_large" }, "bug"],
    [200, { ok: false, apnsStatus: 403, reason: "ExpiredProviderToken" }, "relay-fault"],
    [200, { ok: false, apnsStatus: 403, reason: "InvalidProviderToken" }, "relay-fault"],
    [200, { ok: false, apnsStatus: 403, reason: "MissingProviderToken" }, "relay-fault"],
    [200, { ok: false, apnsStatus: 403, reason: "BadCertificateEnvironment" }, "relay-fault"],
    [200, { ok: false, apnsStatus: 403, reason: "BadCertificateRevoked" }, "relay-fault"],
    [200, { ok: false, apnsStatus: 403, reason: "TopicDisallowed" }, "relay-fault"],
    [401, { ok: false, error: "unauthorized" }, "relay-fault"],
    [403, { ok: false, error: "topic_not_allowed" }, "relay-fault"],
    [403, { ok: false, error: "invalid_send_key" }, "re-key"],
    [429, { ok: false, error: "rate_limited" }, "throttled"],
    [200, { ok: false, apnsStatus: 429, reason: "TooManyRequests", retryAfter: "15" }, "throttled"],
    [502, { ok: false, error: "apns_unavailable" }, "transient"],
    [500, { ok: false, error: "internal_error" }, "transient"],
    [503, { ok: false, error: "service_unavailable" }, "transient"],
    [0, { error: "timeout" }, "transient"],
    [400, { ok: false, error: "bad_request" }, "bug"],
    [418, { ok: false, error: "unexpected" }, "bug"],
    [200, { ok: true, contract: ["v1"], version: "0.1.0" }, "ok"],
  ] satisfies [number, unknown, PluginClass][])(
    "classifies HTTP %i with %o as %s",
    (status, body, expected) => {
      expect(classify(status, body)).toBe(expected);
    },
  );
});
