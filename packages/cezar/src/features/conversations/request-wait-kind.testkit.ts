import { registerWaitKind } from '../../workflows/run/wait-kind-registry.ts';
import { requestWaitKindRegistration } from './request-wait-kind.ts';

// Registers only the conversations request wait kind (without registering the family reconcile participant).
registerWaitKind(requestWaitKindRegistration());
