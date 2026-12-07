import { cardKindsSealed } from '../core/card-kind-registry.ts';
import { registerMergePrCardKind } from './merge-pr-card.ts';

if (!cardKindsSealed()) registerMergePrCardKind();
