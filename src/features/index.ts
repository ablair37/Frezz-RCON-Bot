export * from './admins/index.js';
export * from './identity/index.js';
// Preserve the existing public helper when admins also exports its own validator.
export { requirePlayFabId } from './identity/index.js';
