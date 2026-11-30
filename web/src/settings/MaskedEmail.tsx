import Add from '@mui/icons-material/Add';
import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import Refresh from '@mui/icons-material/Refresh';
import { Alert, Box, Button, Chip, Dialog, DialogContent, DialogTitle, IconButton, MenuItem, Slider, Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { useState } from 'react';
import { del, formatTime, get, patch, post } from '../lib/api';
import { ConfirmDialog, DialogButtons, useAction, useFormAction, useLoad } from '../admin/common';
import { t } from '../i18n';
import { DEFAULT_TOKEN_LENGTH, isValidMaskLocalPart, MAX_TOKEN_LENGTH, MIN_TOKEN_LENGTH, generateMaskToken } from './maskToken';

interface Mask { id: number; email: string; description: string; for_domain: string; integration_url: string; enabled: boolean; status: 'active' | 'disabled' | 'expired'; created_at: number; expires_at: number | null; created_by: string }
interface Listing { items: Mask[]; used: number; limit: number; domains: string[]; creation_enabled: boolean }
interface BatchResult { created: Mask[]; failed: { input: string; error: { code: string; message: string } }[] }
const STATES = { active: t('Active'), disabled: t('Disabled'), expired: t('Expired') };
/** One batch request may create at most this many addresses (the server refuses more). */
const MAX_BATCH = 20;

function MaskDialog({ current, domains, base, onClose, onSaved }: { current: Mask | null; domains: string[]; base: string; onClose: () => void; onSaved: () => void }) {
  const [description, setDescription] = useState(current?.description ?? '');
  const [website, setWebsite] = useState(current?.for_domain ?? '');
  const [url, setUrl] = useState(current?.integration_url ?? '');
  const [domain, setDomain] = useState(domains[0] ?? '');
  const [expires, setExpires] = useState('');
  const [mode, setMode] = useState<'automatic' | 'custom'>('automatic');
  const [length, setLength] = useState(DEFAULT_TOKEN_LENGTH);
  const [token, setToken] = useState(() => generateMaskToken(DEFAULT_TOKEN_LENGTH));
  const [local, setLocal] = useState('');
  const form = useFormAction<string>(() => null);
  const localPart = mode === 'automatic' ? token : local;
  const customInvalid = !current && mode === 'custom' && !isValidMaskLocalPart(local);
  return <Dialog open fullWidth maxWidth="sm" onClose={form.busy ? undefined : onClose}><Box component="form" onSubmit={(e) => {
    e.preventDefault();
    if (customInvalid) return;
    const metadata = { description, for_domain: website, integration_url: url };
    void form.run(() => current ? patch(`${base}/${current.id}`, metadata) : post(base, { ...metadata, domain, local_part: localPart, expires_at: expires ? Math.floor(new Date(expires).getTime() / 1000) : null })).then((ok) => { if (ok) onSaved(); });
  }}>
    <DialogTitle>{current ? t('Edit masked address') : t('Create masked address')}</DialogTitle>
    <DialogContent>{form.formError}<Stack spacing={2} sx={{ pt: 1 }}>
      {current && <TextField label={t('E-mail address')} value={current.email} disabled />}
      <TextField autoFocus label={t('Description')} value={description} onChange={(e) => setDescription(e.target.value)} slotProps={{ htmlInput: { maxLength: 200 } }} />
      <TextField label={t('Website')} value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="example.com" helperText={t('A label for the website, not a sender restriction.')} />
      {!current && <>
        <TextField required select label={t('Domain')} value={domain} onChange={(e) => setDomain(e.target.value)}>{domains.map((d) => <MenuItem key={d} value={d}>{d}</MenuItem>)}</TextField>
        <ToggleButtonGroup exclusive size="small" value={mode} onChange={(_, next: 'automatic' | 'custom' | null) => next && setMode(next)} aria-label={t('Address mode')}>
          <ToggleButton value="automatic">{t('Automatic')}</ToggleButton>
          <ToggleButton value="custom">{t('Custom')}</ToggleButton>
        </ToggleButtonGroup>
        {mode === 'automatic' ? <Stack spacing={1}>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('Shorter tokens are easier to guess; 26 is the default.')}</Typography>
          <Slider aria-label={t('Random part length')} min={MIN_TOKEN_LENGTH} max={MAX_TOKEN_LENGTH} step={1} marks={[{ value: MIN_TOKEN_LENGTH }, { value: DEFAULT_TOKEN_LENGTH }, { value: MAX_TOKEN_LENGTH }]} value={length} valueLabelDisplay="auto" onChange={(_, value) => { const next = value as number; setLength(next); setToken(generateMaskToken(next)); }} />
          <Button size="small" startIcon={<Refresh />} onClick={() => setToken(generateMaskToken(length))}>{t('Regenerate')}</Button>
        </Stack> : <TextField label={t('Masked address')} value={local} error={customInvalid} onChange={(e) => setLocal(e.target.value)} slotProps={{ htmlInput: { maxLength: MAX_TOKEN_LENGTH, spellCheck: false } }} helperText={customInvalid ? t('Use up to 64 letters, digits, dots, hyphens or underscores; case matters. No leading, trailing or double dots.') : t('A manual name is only as private as you make it.')} />}
        <TextField label={t('Full address')} value={`${localPart}@${domain}`} slotProps={{ input: { readOnly: true } }} />
      </>}
      <TextField label={t('Expires at')} type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} slotProps={{ inputLabel: { shrink: true } }} helperText={t('Optional. The address and expiration cannot be changed later.')} />
      <TextField label={t('Integration URL')} type="url" value={url} onChange={(e) => setUrl(e.target.value)} helperText={t('Optional HTTPS link to the entry using this address.')} />
    </Stack></DialogContent>
    <DialogButtons onCancel={onClose} cancelDisabled={form.busy} submit disabled={form.busy || customInvalid} />
  </Box></Dialog>;
}

function BatchDialog({ domains, remaining, base, onClose, onSaved }: { domains: string[]; remaining: number | null; base: string; onClose: () => void; onSaved: () => void }) {
  const [mode, setMode] = useState<'manual' | 'automatic'>('manual');
  const [lines, setLines] = useState('');
  const [count, setCount] = useState(5);
  const [length, setLength] = useState(DEFAULT_TOKEN_LENGTH);
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [url, setUrl] = useState('');
  const [domain, setDomain] = useState(domains[0] ?? '');
  const [expires, setExpires] = useState('');
  const [result, setResult] = useState<BatchResult | null>(null);
  const { run, feedback } = useAction();
  const inputs = mode === 'manual' ? lines.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  const requested = mode === 'manual' ? new Set(inputs).size : count;
  const tooMany = inputs.length > MAX_BATCH;
  const overRemaining = remaining !== null && requested > remaining;
  const ready = requested > 0 && requested <= MAX_BATCH && !tooMany && !overRemaining && Boolean(domain);
  const expiresAt = expires ? Math.floor(new Date(expires).getTime() / 1000) : null;
  return <Dialog open fullWidth maxWidth="sm" onClose={onClose}><Box component="form" onSubmit={(e) => {
    e.preventDefault();
    if (!ready) return;
    const metadata = { description, for_domain: website, integration_url: url, domain, expires_at: expiresAt };
    void run(async () => {
      const outcome = mode === 'manual'
        ? await post<BatchResult>(`${base}/batch`, { mode: 'manual', local_parts: lines, ...metadata })
        : await post<BatchResult>(`${base}/batch`, { mode: 'auto', count, length, ...metadata });
      if (outcome.failed.length) { setResult(outcome); } else { onSaved(); }
    });
  }}>
    <DialogTitle>{t('Create masked addresses in bulk')}</DialogTitle>
    <DialogContent>{feedback}<Stack spacing={2} sx={{ pt: 1 }}>
      <ToggleButtonGroup exclusive size="small" value={mode} onChange={(_, next: 'manual' | 'automatic' | null) => next && setMode(next)} aria-label={t('Address mode')}>
        <ToggleButton value="manual">{t('Custom')}</ToggleButton>
        <ToggleButton value="automatic">{t('Automatic')}</ToggleButton>
      </ToggleButtonGroup>
      {mode === 'manual' ? <TextField multiline minRows={4} label={t('Masked addresses')} value={lines} onChange={(e) => setLines(e.target.value)} helperText={tooMany ? t('At most 20 per batch.') : t('One address per line; duplicates are reported.')} error={tooMany} slotProps={{ htmlInput: { spellCheck: false } }} /> : <Stack spacing={1}>
        <TextField type="number" label={t('How many')} value={count} onChange={(e) => setCount(Math.max(1, Math.min(MAX_BATCH, Number(e.target.value) || 1)))} slotProps={{ htmlInput: { min: 1, max: MAX_BATCH } }} />
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('Shorter tokens are easier to guess; 26 is the default.')}</Typography>
        <Slider aria-label={t('Random part length')} min={MIN_TOKEN_LENGTH} max={MAX_TOKEN_LENGTH} step={1} marks={[{ value: MIN_TOKEN_LENGTH }, { value: DEFAULT_TOKEN_LENGTH }, { value: MAX_TOKEN_LENGTH }]} value={length} valueLabelDisplay="auto" onChange={(_, value) => setLength(value as number)} />
      </Stack>}
      <TextField required select label={t('Domain')} value={domain} onChange={(e) => setDomain(e.target.value)}>{domains.map((d) => <MenuItem key={d} value={d}>{d}</MenuItem>)}</TextField>
      <TextField label={t('Description')} value={description} onChange={(e) => setDescription(e.target.value)} slotProps={{ htmlInput: { maxLength: 200 } }} />
      <TextField label={t('Website')} value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="example.com" helperText={t('A label for the website, not a sender restriction.')} />
      <TextField label={t('Expires at')} type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} slotProps={{ inputLabel: { shrink: true } }} helperText={t('Optional. The address and expiration cannot be changed later.')} />
      <TextField label={t('Integration URL')} type="url" value={url} onChange={(e) => setUrl(e.target.value)} helperText={t('Optional HTTPS link to the entry using this address.')} />
      {overRemaining && <Alert severity="warning">{t('Only {{remaining}} more can be created now.', { remaining })}</Alert>}
      {result && <Alert severity="warning" onClose={() => setResult(null)}>
        <Typography variant="body2">{t('{{created}} created, {{failed}} failed.', { created: result.created.length, failed: result.failed.length })}</Typography>
        {result.failed.map((f, index) => <Typography key={`${f.input}-${index}`} variant="caption" sx={{ display: 'block', overflowWrap: 'anywhere' }}>{f.input}: {f.error.message}</Typography>)}
      </Alert>}
    </Stack></DialogContent>
    <DialogButtons label={t('Create batch')} onCancel={onClose} submit disabled={!ready} />
  </Box></Dialog>;
}

export function MaskedAddresses({ accountId }: { accountId?: number }) {
  const base = accountId ? `/api/accounts/${accountId}/masked-addresses` : '/api/me/masked-addresses';
  const masks = useLoad(() => get<Listing>(base), [base]);
  const [dialog, setDialog] = useState<{ current: Mask | null } | null>(null);
  const [batching, setBatching] = useState(false);
  const [removing, setRemoving] = useState<Mask | null>(null);
  const [search, setSearch] = useState('');
  const { run, feedback } = useAction();
  const filtered = masks.data?.items.filter((m) => `${m.email} ${m.description} ${m.for_domain}`.toLowerCase().includes(search.toLowerCase())) ?? [];
  const createDisabled = !masks.data?.creation_enabled || masks.data.used >= masks.data.limit || !masks.data.domains.length;
  return (
    <Stack spacing={2}>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('Create a separate address for each website. Mail arrives in your existing mailbox and replies use the same masked address.')}</Typography>
      {feedback}{masks.error && <Alert severity="error">{masks.error}</Alert>}
      <Stack direction="row" spacing={2} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Button startIcon={<Add />} variant="contained" disabled={createDisabled} onClick={() => setDialog({ current: null })}>{t('Create masked address')}</Button>
        <Button startIcon={<Add />} variant="outlined" disabled={createDisabled} onClick={() => setBatching(true)}>{t('Create batch')}</Button>
        {masks.data && <Typography variant="body2">{t('{{used}} of {{limit}} masked addresses', { used: masks.data.used, limit: masks.data.limit })}</Typography>}
        <TextField size="small" label={t('Search')} value={search} onChange={(e) => setSearch(e.target.value)} />
      </Stack>
      <Box sx={{ overflow: 'auto' }}><Table size="small" aria-label={t('Masked addresses')}><TableHead><TableRow>
        <TableCell>{t('E-mail address')}</TableCell><TableCell>{t('Status')}</TableCell><TableCell>{t('Created')}</TableCell><TableCell>{t('Expires at')}</TableCell><TableCell>{t('Actions')}</TableCell>
      </TableRow></TableHead><TableBody>{filtered.map((m) => <TableRow key={m.id}>
        <TableCell sx={{ minWidth: 230 }}><Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{m.email}<IconButton size="small" aria-label={t('Copy {{address}}', { address: m.email })} onClick={() => void run(() => navigator.clipboard.writeText(m.email), t('Copied'))}><ContentCopy fontSize="inherit" /></IconButton></Typography>
          <Typography
            variant="caption"
            sx={{ color: 'text.secondary', display: 'block' }}>{[m.description, m.for_domain].filter(Boolean).join(' · ')}</Typography>
          {m.integration_url && <Button size="small" component="a" href={m.integration_url} target="_blank" rel="noopener noreferrer">{t('Open website')}</Button>}
        </TableCell>
        <TableCell><Chip size="small" variant="outlined" label={STATES[m.status]} /></TableCell>
        <TableCell><Typography variant="caption">{formatTime(m.created_at)}</Typography><Typography
          variant="caption"
          sx={{ color: 'text.secondary', display: 'block' }}>{m.created_by}</Typography></TableCell>
        <TableCell>{m.expires_at ? formatTime(m.expires_at) : t('Never')}</TableCell>
        <TableCell><Stack direction="row" spacing={0.5}>
          <Button size="small" disabled={m.status === 'expired' || (!masks.data?.creation_enabled && !m.enabled)} onClick={() => void run(() => patch(`${base}/${m.id}`, { enabled: !m.enabled })).then((ok) => { if (ok) void masks.reload(); })}>{m.enabled ? t('Disable') : t('Enable')}</Button>
          <IconButton size="small" aria-label={t('Edit {{name}}', { name: m.email })} onClick={() => setDialog({ current: m })}><Edit fontSize="small" /></IconButton>
          <IconButton size="small" aria-label={t('Delete {{name}}', { name: m.email })} onClick={() => setRemoving(m)}><Delete fontSize="small" /></IconButton>
        </Stack></TableCell>
      </TableRow>)}</TableBody></Table></Box>
      {masks.data && !filtered.length && <Typography sx={{ color: 'text.secondary' }}>{t('No masked addresses found.')}</Typography>}
      {dialog && <MaskDialog current={dialog.current} domains={masks.data?.domains ?? []} base={base} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void masks.reload(); }} />}
      {batching && <BatchDialog domains={masks.data?.domains ?? []} remaining={masks.data ? masks.data.limit - masks.data.used : null} base={base} onClose={() => setBatching(false)} onSaved={() => { setBatching(false); void masks.reload(); }} />}
      <ConfirmDialog open={Boolean(removing)} title={t('Delete masked address')} text={t('This address will stop working permanently and will never be reassigned. Existing mail is kept.')} onClose={() => setRemoving(null)} onConfirm={() => { if (removing) void run(() => del(`${base}/${removing.id}`)).then((ok) => { if (ok) { setRemoving(null); void masks.reload(); } }); }} />
      {!accountId && <MaskIntegrations />}
    </Stack>
  );
}

function MaskIntegrations() {
  const tokens = useLoad(() => get<{ id: number; name: string; expires_at: number }[]>('/api/me/masked-addresses/tokens'), []);
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');
  const { run, feedback } = useAction();
  return (
    <Box component="section" aria-label={t('Mask integrations')} sx={{ borderTop: 1, borderColor: 'divider', pt: 2 }}>
      <Typography variant="h6">{t('Mask integrations')}</Typography>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('These tokens can manage your masked addresses only. They cannot read or send mail. Tokens expire after 90 days.')}</Typography>
      {feedback}{tokens.error && <Alert severity="error">{tokens.error}</Alert>}
      <Stack direction="row" spacing={1} sx={{ my: 2 }}><TextField size="small" label={t('Integration name')} value={name} onChange={(e) => setName(e.target.value)} /><Button disabled={!name.trim()} onClick={() => void run(async () => { const value = await post<{ token: string }>('/api/me/masked-addresses/tokens', { name, expires_at: Math.floor(Date.now() / 1000) + 90 * 86400 }); setSecret(value.token); setName(''); await tokens.reload(); })}>{t('Create token')}</Button></Stack>
      {secret && <Alert severity="success" onClose={() => setSecret('')}><Typography variant="body2">{t('Copy this token now. It is shown only once.')}</Typography><TextField label={t('Integration token')} value={secret} fullWidth slotProps={{ input: { readOnly: true } }} sx={{ my: 1 }} /><Button onClick={() => void run(() => navigator.clipboard.writeText(secret), t('Copied'))}>{t('Copy')}</Button></Alert>}
      <Typography variant="caption" component="div" sx={{ overflowWrap: 'anywhere' }}>{t('Session URL')}: {window.location.origin}/api/masked-email/session</Typography>
      <Typography variant="caption" component="div" sx={{ overflowWrap: 'anywhere' }}>{t('JMAP URL')}: {window.location.origin}/api/masked-email/jmap</Typography>
      {tokens.data?.map((token) => <Stack key={token.id} direction="row" spacing={1} sx={{ alignItems: 'center' }}><Typography variant="body2" sx={{ flex: 1 }}>{token.name} · {formatTime(token.expires_at)}</Typography><Button onClick={() => void run(() => del(`/api/me/masked-addresses/tokens/${token.id}`)).then((ok) => { if (ok) void tokens.reload(); })}>{t('Revoke')}</Button></Stack>)}
    </Box>
  );
}
