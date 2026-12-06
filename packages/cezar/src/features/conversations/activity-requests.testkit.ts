import {
  activityRequestReadersSealed,
  registerActivityRequestReader,
  sealActivityRequestReaders,
} from '../../core/activity-requests-registry.ts';
import { conversationsActivityRequestReader } from './activity-requests.ts';

if (!activityRequestReadersSealed()) {
  registerActivityRequestReader(conversationsActivityRequestReader);
  sealActivityRequestReaders();
}
