// @cinderdb/wire: Google's wire protocols on cinder, so the official Firebase and Google Cloud SDKs connect
// unmodified (by endpoint, like the emulators). See docs/wire.md.

export { createWireServer, firestoreGrpcService, type WireServer, type WireServerOptions, type HttpHandler } from "./server";
export {
  FirestoreService,
  autoId,
  type AuthResult,
  type Caller,
  type FirestoreServiceOptions,
  type PolicyLike,
  type WireAuditEvent,
  type WireRequestInfo,
} from "./firestore";
export { createGrpcRouter, type GrpcRouter, type GrpcService, type Handler, type CallContext } from "./grpc";
export { createRestHandler, type RestOptions } from "./rest";
export { createWebChannelHandler, type WebChannelOptions, type WebChannelHandler } from "./webchannel";
export { listenStream, writeStream, resumeToken, parseResumeToken } from "./listen";
export { WireError, codeOf, grpcStatusOf, type Code } from "./errors";
export { protoRoot, lookupType, serviceMethods, messageToJson, jsonToObject, encodeJson, decodeToJson } from "./proto";
export { fromValue, toValue, fromFields, toFields, toDocument, documentName, parseName } from "./values";
export { createIdentityToolkitHandler, type IdentityToolkitOptions, type CustomTokenSigner } from "./identity";
export { userJson, type IdentityAdminAccess } from "./identity-admin";
export { createAuthEmulatorStore, type AuthEmulatorStore, type EmulatorOobCode, type EmulatorVerificationCode } from "./identity-emulator";
export { createFirebaseStorageHandler, type FirebaseStorageOptions } from "./firebase-storage";
export { createGcsJsonApiHandler, type GcsJsonApiOptions } from "./gcs";
export { verifyServiceAccountToken, type TrustedServiceAccount } from "./service-accounts";
