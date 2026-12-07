import { cardKindsSealed } from '../core/card-kind-registry.ts';
import { registerStartTaskCardKind } from './start-task-card.ts';

if (!cardKindsSealed()) registerStartTaskCardKind();
