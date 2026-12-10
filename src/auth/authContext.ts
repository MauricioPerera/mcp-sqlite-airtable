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

// Credentials stay in the request context; tools may forward them only to a fixed same-origin API route.
const apiHttpContext=new AsyncLocalStorage<{origin:string;bearer?:string}>();
export const getApiHttpContext=()=>apiHttpContext.getStore();
export function runWithApiHttpContext<T>(context:{origin:string;bearer?:string},fn:()=>T):T{return apiHttpContext.run(context,fn);}
