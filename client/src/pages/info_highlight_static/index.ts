/** Info Highlight 静态页（原理 / 条款等）：活跃秒心跳，计入 visit_stats.page_sec */
import { resolveApiBase } from '../../shared/api/resolveApiBase';
import { initClientActivityPing } from '../../shared/core/clientActivityPing';

initClientActivityPing(resolveApiBase());
