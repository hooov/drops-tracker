(() => {
  const OPERATIONS = { ViewerDropsDashboard: 'directory', DropChannelCampaignsProgress: 'dayRewards' };
  const NAMES = Object.keys(OPERATIONS);
  const GQL = 'https://gql.twitch.tv/gql';
  const realFetch = window.fetch;
  const names = (text) => typeof text === 'string' && NAMES.some((op) => text.includes(op));

  async function watch(copy, bodyText) {
    try {
      const text = await bodyText;
      const ops = names(text) ? [].concat(JSON.parse(text)).map((o) => o?.operationName) : [];
      const wanted = ops.map((op, at) => [OPERATIONS[op], at]).filter(([type]) => typeof type === 'string');
      if (!wanted.length) {
        // WARNING: an unread copy would hold the whole answer in memory, seen 2026-11-07
        copy.body?.cancel();
        return;
      }
      const answer = await copy.json();
      for (const [type, at] of wanted) {
        const item = Array.isArray(answer) ? answer[at] : answer;
        if (!item || typeof item !== 'object') continue;
        window.postMessage({ source: 'drops-tracker', type, item }, window.location.origin);
      }
    } catch {
    }
  }

  // WARNING: read-only. Never wrap or copy a request it does not read: this page reports watched minutes, and a failed report loses the minute (tests/page-hook.test.mjs), seen 2026-11-22
  window.fetch = function fetch(input, init) {
    let bodyText = null;
    try {
      const url = typeof input === 'string' ? input : input?.url ?? String(input);
      if (url.startsWith(GQL)) {
        if (typeof init?.body === 'string') {
          bodyText = names(init.body) ? init.body : null;
        } else if (input instanceof Request) {
          // NOTE: a Request's body is used up by the real call, so it is cloned first and its answer dropped unless it names an operation read, seen 2026-11-22
          bodyText = input.clone().text();
        }
      }
    } catch {
      bodyText = null;
    }
    const pending = realFetch.apply(this, arguments);
    if (!bodyText) return pending;
    // NOTE: clone before the page gets the response; it reads at once and a read body cannot be copied, seen 2026-11-22
    return pending.then((res) => {
      try {
        watch(res.clone(), bodyText);
      } catch {
      }
      return res;
    });
  };
})();
