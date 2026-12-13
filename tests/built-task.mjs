import { defineTask } from '@absolutejs/compute';
export default defineTask(import.meta.url, (n) => n * 2);
