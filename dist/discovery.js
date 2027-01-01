import { RelayError } from "./model.js";
import { fields, object, text, identifier, scopesOverlap } from "./continuity.js";
import { boundedPage } from "./overview.js";
import { hash } from "./data.js";
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
// Normalization is for candidate recall only. It cannot authorize a write or scope selection.
const equivalents = [
    ['版面', '布局', '页面', '排版', 'layout'], ['观测', '监测', 'monitoring'],
    ['切换', '更换', '换样式', '换版', '变换'], ['复用', '共用', '共享', 'reuse'],
    ['拖拽', '拖动', '拖放', 'drag'], ['存档', '保存游戏', 'savegame'],
    ['读档', '加载存档', '恢复存档'], ['计分', '评分', '得分', '分数', 'scoring'],
    ['输入', '按键', 'input'], ['结算', '奖励发放'], ['记忆', 'memory'],
    ['对话', '会话', 'session'], ['边界', '限制', '约束'], ['决定', '决策', 'decision']
];
const stop = new Set(['的', '了', '是', '在', '和', '与', '这个', '一下', '怎么', '什么', '问题', '分析', '请', '我', '要', '先', '继续', '帮', '帮我', '如何', '是否', '现在', '目前', '有没有', 'the', 'a', 'an', 'to', 'for', 'of', 'and', 'is', 'can']);
function chineseNumber(s) {
    const digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    let n = 0, digit = 0;
    for (const c of s) {
        if (c === '十' || c === '百') {
            n += (digit || 1) * (c === '十' ? 10 : 100);
            digit = 0;
        }
        else
            digit = digits[c];
    }
    return String(n + digit);
}
export function normalizeSearch(value) {
    let s = value.normalize('NFKC').toLowerCase().replace(/第\s*([零〇一二两三四五六七八九十百]+)\s*(天|日|关|章|版)/g, (_, n, u) => `第${chineseNumber(n)}${u}`).replace(/第\s*(\d+)\s*(天|日|关|章|版)/g, '第$1$2');
    for (const group of equivalents)
        for (const variant of [...group].sort((a, b) => b.length - a.length)) {
            s = s.replace(new RegExp(/[a-z]/.test(variant) ? `\\b${variant}\\b` : variant, 'g'), group[0]);
        }
    return s;
}
function tokens(value) {
    const normalized = normalizeSearch(value), result = new Set();
    for (const item of segmenter.segment(normalized))
        if (item.isWordLike && !stop.has(item.segment))
            result.add(item.segment);
    for (const match of normalized.matchAll(/第\d+[天日关章版]|[a-z0-9_]+(?:[.\/-][a-z0-9_]+)+/g))
        result.add(match[0]);
    return result;
}
export function rank(index, query, scope, kinds) {
    const q = tokens(query), normalized = normalizeSearch(query);
    const rows = index.rows.filter(r => (['active', 'open'].includes(r.lifecycle)) && (!kinds || kinds.includes(r.kind)));
    const docs = rows.map(r => ({ r, content: tokens(`${r.id} ${r.search_text}`), scope: tokens(r.terms.join(' ')) }));
    const frequencies = new Map();
    for (const { content } of docs)
        for (const t of q)
            if (content.has(t))
                frequencies.set(t, (frequencies.get(t) ?? 0) + 1);
    return docs.map(({ r, content, scope: scopeTerms }) => {
        const matches = [...q].filter(t => content.has(t));
        const scopeMatches = [...q].filter(t => scopeTerms.has(t) && !content.has(t));
        const exact = new RegExp(`(^|[^a-z0-9_.-])${r.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9_.-])`, 'i').test(normalized);
        let score = matches.reduce((n, t) => n + 1 + Math.log(1 + docs.length / (frequencies.get(t) ?? 1)), 0) + scopeMatches.length * .2;
        if (exact)
            score += 20;
        if (scope && scopesOverlap(scope, r.scopes))
            score += .25;
        // Scope labels alone do not manufacture a relevant record.
        if (!matches.length && !exact)
            score = 0;
        return { r, score: Math.round(score * 1000) / 1000, matches, scope_matches: scopeMatches };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score || a.r.id.localeCompare(b.r.id, 'en'));
}
export function candidate(row) { const { search_text: _search, terms: _terms, refs: _refs, code_refs: _code, ...r } = row; return r; }
export function discover(index, revision, inputValue, reads, logical_reads) {
    const input = object(inputValue);
    fields(input, ['query'], ['kinds', 'scopes', 'max_bytes', 'cursor', 'limit']);
    text(input.query, 4000);
    const kinds = ['requirement', 'state', 'decision', 'scoped_decision', 'knowledge', 'task', 'question', 'code_pointer'];
    if (input.kinds !== undefined && (!Array.isArray(input.kinds) || input.kinds.some(k => !kinds.includes(k))))
        throw new RelayError('INVALID_DATA', 'Unknown discovery kind.', { field: 'kinds', allowed: kinds });
    if (input.scopes !== undefined) {
        if (!Array.isArray(input.scopes) || input.scopes.length > 30)
            throw new RelayError('INVALID_SCOPE', 'At most 30 scope hints.');
        for (const x of input.scopes) {
            const s = object(x);
            fields(s, ['feature_id', 'module_id']);
            identifier(s.feature_id);
            if (s.module_id !== null)
                identifier(s.module_id);
        }
    }
    const ranked = rank(index, input.query, input.scopes, input.kinds);
    const results = ranked.map(({ r, score, matches, scope_matches }) => ({ ...candidate(r), score, matched_terms: matches, matched_scope_terms: scope_matches, detail_query: { ids: [r.id] }, execution_authority: false }));
    const key = hash({ revision, query: input.query, kinds: input.kinds ?? null, scopes: input.scopes ?? null });
    return boundedPage(results, { schema_version: '0.1', project_id: index.project_id, revision, status: results.length ? 'candidates' : 'no_match', execution_authority: false, reads, ...(logical_reads ? { logical_reads } : {}) }, { ...input, max_bytes: input.max_bytes ?? 20000 }, key);
}
//# sourceMappingURL=discovery.js.map