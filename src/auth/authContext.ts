import { AsyncLocalStorage } from 'node:async_hooks';
import { ROOT_ADMIN_PRINCIPAL, type AuthPrincipal } from './authTypes.js';

const principalStorage = new AsyncLocalStorage<AuthPrincipal>();

export function runWithPrincipal<T>(
  principal: AuthPrincipal,
  fn: () => T,
): T {
  return principalStorage.run(principal, fn);
}

export function getActivePrincipal(fallback: AuthPrincipal = ROOT_ADMIN_PRINCIPAL): AuthPrincipal {
  return principalStorage.getStore() ?? fallback;
}
