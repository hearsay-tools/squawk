import { cardKindsSealed, registerCardKind } from '../../core/card-kind-registry.ts';
import { reviewThreadsCardKind } from './review-threads-card.ts';

if (!cardKindsSealed()) registerCardKind(reviewThreadsCardKind);
