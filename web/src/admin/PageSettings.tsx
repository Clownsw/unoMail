// What every visitor sees of this server: the name in the browser tab, on the sign-in page and in
// the greetings of the mail protocols, and the footer line. Both are text only; the keys, cookies
// and plug-in names that identify the server are not affected.

import { Alert, Box, Button, Card, CardContent, Chip, Stack, TableBody, TableCell, TableRow, TextField, Typography } from '@mui/material';
import { useState } from 'react';
import { get, patch } from '../lib/api';
import { t } from '../i18n';
import { loadSite, renderFooter } from '../lib/site';
import { PageHeader, ScrollTable, useAction, useLoad } from './common';

interface SettingsResponse {
  values: Record<string, unknown>;
  defaults: Record<string, unknown>;
  overridden: string[];
}

export function PageSettings() {
  const { data, error, reload } = useLoad(() => get<SettingsResponse>('/api/settings'), []);
  const { run, feedback } = useAction();
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  if (error) return <Alert severity="error">{error}</Alert>;
  if (!data) return null;

  const text = (key: string) => drafts[key] ?? String(data.values[key] ?? '');
  const overridden = (key: string) => data.overridden.includes(key);

  const save = async (key: string, value: string | null) => {
    if (await run(() => patch('/api/settings', { [key]: value }), value === null ? t('Reset to default') : t('Setting saved'))) {
      // Only this field: what is being typed in the other one stays.
      setDrafts(({ [key]: _saved, ...others }) => others);
      await reload();
      // The tab title, the sign-in page and the footer of this browser follow at once.
      void loadSite();
    }
  };

  // Filled in as the administrator types, so the placeholders can be seen doing their work.
  const previewName = text('site_name').trim() || String(data.defaults['site_name'] ?? '');
  const previewFooter = renderFooter(text('footer_text'), previewName);

  const row = (key: string, label: string, help: string, maxLength: number) => (
    <TableRow key={key}>
      <TableCell sx={{ width: '42%', minWidth: 220 }}>
        <Typography>{label}</Typography>
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {help}
        </Typography>
      </TableCell>
      <TableCell>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start', width: '100%' }}>
          <TextField
            value={text(key)}
            onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
            sx={{ flex: 1, minWidth: 0, maxWidth: 340 }}
            slotProps={{ htmlInput: { 'aria-label': label, maxLength } }}
          />
          <Button disabled={drafts[key] === undefined} onClick={() => void save(key, (drafts[key] ?? '').trim())}>
            {t('Save')}
          </Button>
        </Stack>
      </TableCell>
      <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
        {overridden(key) ? (
          <>
            <Chip size="small" label={t('changed')} color="primary" sx={{ mr: 1 }} />
            <Button size="small" onClick={() => void save(key, null)} aria-label={t('Reset {{label}}', { label })}>
              {t('Reset')}
            </Button>
          </>
        ) : (
          <Chip size="small" label={t('default')} variant="outlined" />
        )}
      </TableCell>
    </TableRow>
  );

  return (
    <>
      <PageHeader title={t('Page settings')} />
      <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
        {t('Shown in the browser tab, on the sign-in page and in the greetings of the mail protocols. Text only: cookies, keys and plug-in names do not change.')}
      </Typography>
      {feedback}
      <Card variant="outlined" sx={{ mb: 2 }}>
        <CardContent sx={{ pb: '8px !important' }}>
          <ScrollTable size="small" aria-label={t('Page settings')} sx={{ mt: 1, '& tr:last-of-type td': { borderBottom: 0 } }}>
            <TableBody>
              {row('site_name', t('Site name'), t('Used by the browser tab, the sign-in page, the side navigation and the servers’ greetings.'), 64)}
              {row('footer_text', t('Footer'), t('{year} and {site_name} are replaced when it is shown; leave it empty to hide the footer.'), 200)}
            </TableBody>
          </ScrollTable>
        </CardContent>
      </Card>
      <Card variant="outlined">
        <CardContent>
          <Typography variant="h6">{t('Preview')}</Typography>
          <Box sx={{ mt: 1 }}>
            <Typography variant="h4" component="p" color="primary" sx={{ fontWeight: 600, wordBreak: 'break-word' }}>
              {previewName}
            </Typography>
            <Typography variant="caption" component="p" sx={{ color: 'text.secondary', opacity: 0.8, mt: 1 }}>
              {previewFooter || '—'}
            </Typography>
          </Box>
        </CardContent>
      </Card>
    </>
  );
}
