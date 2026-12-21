// Minimal contracts for text-only turns. The host always supplies both IDs.
export const CoreErrorType = {InvalidTurnPhase:"invalid_turn_phase"}
export function createTurnId(){throw Error("Missing host turn id")}
export function createCoreError(type,message,details){return Object.assign(Error(message),{type,details})}
export function modelMessageContentToText(value){return String(value)}
