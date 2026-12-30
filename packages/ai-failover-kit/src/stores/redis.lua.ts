/**
 * `limits/algorithms.ts` in Lua, so that Redis can judge and write in one step.
 * The state is a list of values with a space between them. Numbers keep all 17 digits.
 *
 * KEYS: one per rule. ARGV: mode, now or '' for the clock of Redis, then nine values per rule:
 * type, limit, period, rate, cost, id, then, start, end
 */
export const SCRIPT = `
local mode, now = ARGV[1], tonumber(ARGV[2])
if not now then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end
local EPS, max, min = 1e-6, math.max, math.min
local function text(v) return type(v) == 'number' and string.format('%.17g', v) or v end
local function read(key)
  local s = {}
  for v in string.gmatch(redis.call('GET', key) or '', '%S+') do s[#s + 1] = v end
  return s
end
local function numbers(s)
  local n = {}
  for i, v in ipairs(s) do n[i] = tonumber(v) end
  return n
end
local function write(key, state, ttl)
  if ttl <= 0 or #state == 0 then return redis.call('DEL', key) end
  local out = {}
  for i, v in ipairs(state) do out[i] = text(v) end
  redis.call('SET', key, table.concat(out, ' '), 'PX', math.ceil(ttl))
end

local function take(r, raw, now, cost)
  local limit, never, s = r.limit, cost > r.limit, numbers(raw)
  if r.type == 'fixed-window' or r.type == 'quota' then
    local start, stop = r.start, r.stop
    if not start then start = now - now % r.period; stop = start + r.period end
    if s[1] and s[1] > start then start, stop = s[1], s[2] end
    local used = s[1] == start and s[3] or 0
    local ok = used + cost <= limit + EPS
    if ok then used = used + cost end
    return ok, max(0, limit - used), ok and 0 or (never and '' or stop - now), used > 0 and stop - now or 0, 0, { start, stop, used }, stop - now
  elseif r.type == 'sliding-window' then
    local p = r.period
    now = max(now, s[1] or 0)
    local start, cur, prev = now - now % p, 0, 0
    if s[1] == start then cur, prev = s[2], s[3] elseif s[1] == start - p then prev = s[2] end
    local elapsed = (now - start) / p
    local used = cur + prev * (1 - elapsed)
    local ok, retry = used + cost <= limit + EPS, 0
    if never then retry = ''
    elseif not ok then
      if cur + cost <= limit then retry = (1 - (limit - cur - cost) / prev - elapsed) * p
      else retry = (1 - elapsed + 1 - (limit - cost) / cur) * p end
    end
    if ok then cur = cur + cost end
    return ok, max(0, limit - used - (ok and cost or 0)), retry,
      cur > 0 and start + 2 * p - now or (prev > 0 and start + p - now or 0), 0, { start, cur, prev }, start + 2 * p - now
  elseif r.type == 'sliding-log' then
    local p, log, used = r.period, {}, 0
    for i = 1, #s, 2 do
      if s[i] > now - p then log[#log + 1] = s[i]; log[#log + 1] = s[i + 1]; used = used + s[i + 1] end
    end
    local ok = used + cost <= limit + EPS
    local retry = ok and 0 or ''
    if not ok and not never then
      local left = used
      for i = 1, #log, 2 do
        left = left - log[i + 1]
        if left + cost <= limit + EPS then retry = log[i] + p - now; break end
      end
    end
    if ok and cost > 0 then
      used = used + cost
      if log[#log - 1] == now then log[#log] = log[#log] + cost else log[#log + 1] = now; log[#log + 1] = cost end
    end
    local rest = #log > 0 and log[#log - 1] + p - now or 0
    return ok, max(0, limit - used), retry, rest, 0, log, rest
  elseif r.type == 'token-bucket' then
    local at = max(now, s[2] or now)
    local tokens = min(limit, (s[1] or limit) + (at - (s[2] or at)) * r.rate)
    local ok = tokens + EPS >= cost
    local retry = ok and 0 or (never and '' or (cost - tokens) / r.rate)
    if ok then tokens = tokens - cost end
    local full = (limit - tokens) / r.rate
    return ok, max(0, tokens), retry, full, 0, { tokens, at }, full
  elseif r.type == 'gcra' or r.type == 'leaky-bucket' then
    local free = max(now, s[1] or now)
    local wait = free - now
    local early = wait + r.rate * cost - r.rate * limit
    local ok = early <= EPS
    if ok then free = free + r.rate * cost end
    return ok, max(0, limit - (free - now) / r.rate), ok and 0 or (never and '' or early), free - now,
      ok and r.type == 'leaky-bucket' and wait or 0, { free }, free - now
  end
  -- concurrency
  local leases, last = {}, now
  for i = 1, #raw, 2 do
    local till = tonumber(raw[i + 1])
    if till > now then leases[#leases + 1] = raw[i]; leases[#leases + 1] = till; last = max(last, till) end
  end
  local ok = #leases / 2 + cost <= limit
  if ok and cost > 0 then leases[#leases + 1] = r.id; leases[#leases + 1] = now + r.period; last = max(last, now + r.period) end
  return ok, max(0, limit - #leases / 2), ok and 0 or 1000, '', 0, leases, last - now
end

local function amend(r, raw, now)
  local s, delta, at = numbers(raw), r.cost, r.at
  if r.type == 'fixed-window' or r.type == 'quota' then
    if not s[1] or at < s[1] or at >= s[2] then return end
    return { s[1], s[2], max(0, s[3] + delta) }, s[2] - now
  elseif r.type == 'sliding-window' then
    local start = at - at % r.period
    if s[1] == start then s[2] = max(0, s[2] + delta)
    elseif s[1] == start + r.period then s[3] = max(0, s[3] + delta)
    else return end
    return s, s[1] + 2 * r.period - now
  elseif r.type == 'sliding-log' then
    if #s == 0 then return end
    for i = 1, #s, 2 do if s[i] == at then s[i + 1] = max(0, s[i + 1] + delta) end end
    return s, s[#s - 1] + r.period - now
  elseif r.type == 'token-bucket' then
    local t = max(now, s[2] or now)
    local tokens = min(r.limit, min(r.limit, (s[1] or r.limit) + (t - (s[2] or t)) * r.rate) - delta)
    return { tokens, t }, (r.limit - tokens) / r.rate
  elseif r.type == 'gcra' or r.type == 'leaky-bucket' then
    local free = max(now, max(now, s[1] or now) + r.rate * delta)
    return { free }, free - now
  end
  if #raw == 0 then return end
  local leases, last = {}, now
  for i = 1, #raw, 2 do
    if raw[i] ~= r.id then leases[#leases + 1] = raw[i]; leases[#leases + 1] = tonumber(raw[i + 1]); last = max(last, tonumber(raw[i + 1])) end
  end
  return leases, last - now
end

local rules, steps, all = {}, {}, true
for i, key in ipairs(KEYS) do
  local a = 2 + (i - 1) * 9
  local r = {
    type = ARGV[a + 1], limit = tonumber(ARGV[a + 2]), period = tonumber(ARGV[a + 3]), rate = tonumber(ARGV[a + 4]), cost = tonumber(ARGV[a + 5]),
    id = ARGV[a + 6], at = tonumber(ARGV[a + 7]), start = tonumber(ARGV[a + 8]), stop = tonumber(ARGV[a + 9]),
  }
  rules[i] = r
  if mode == 'amend' then
    local state, ttl = amend(r, read(key), now)
    if state then write(key, state, ttl) end
  else
    r.raw = read(key)
    steps[i] = { take(r, r.raw, now, r.cost) }
    all = all and steps[i][1]
  end
end
local out = { text(now) }
if mode == 'amend' then return out end
local commit = all and mode == 'take'
for i, key in ipairs(KEYS) do
  local s = steps[i]
  if commit then
    write(key, s[6], s[7])
  else
    local _, remaining, _, reset = take(rules[i], rules[i].raw, now, 0)
    s[2], s[4] = remaining, reset
  end
  out[#out + 1] = s[1] and '1' or '0'
  for n = 2, 5 do out[#out + 1] = text(s[n]) end
end
return out
`;
