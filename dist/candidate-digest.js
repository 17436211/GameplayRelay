import { createHash } from 'node:crypto';
import { canonical, hash, orderedJSON } from "./data.js";
// The revision checksum authenticates stored bytes, not their spelling.
// Prove the prefix equals the parsed value's canonical bytes in bounded
// chunks (including separators), or take the original full-hash path.
function matches(events, count, inner) {
    let offset = 0;
    for (let i = 0; i < count; i += 128) {
        const part = events.slice(i, Math.min(i + 128, count));
        if (!orderedJSON(part))
            return false;
        const text = JSON.stringify(part).slice(1, -1);
        if (i && inner[offset++] !== ',')
            return false;
        if (!inner.startsWith(text, offset))
            return false;
        offset += text.length;
    }
    return offset === inner.length;
}
// Called at the old guard site, before compilation or normalization. The
// appended events are the ones in the candidate, not a second request read.
export function candidateDigest(candidate, count, inner) {
    if (!matches(candidate.events, count, inner))
        return hash(candidate);
    const { events, ...header } = candidate;
    const suffix = canonical(header);
    const delta = canonical(events.slice(count)).slice(1, -1);
    return createHash('sha256').update('{"events":[').update(inner)
        .update(inner && delta ? ',' : '').update(delta).update('],').update(suffix.slice(1)).digest('hex');
}
//# sourceMappingURL=candidate-digest.js.map