import { CameraView, useCameraPermissions } from 'expo-camera';
import { randomUUID } from 'expo-crypto';
import { Redirect, useIsFocused } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { FlatList, Platform, Switch, Text, TextInput, View } from 'react-native';
import { ItemPicker, QtyPrompt } from '../../components/pickers';
import { Button, Card, Empty, Muted, colors, s, showError } from '../../components/ui';
import { formatQty } from '../../core/codes';
import type { InventoryLine } from '../../core/inventoryExcel';
import { cleanScan, ScanDeduper, type ScanSource } from '../../core/scanInput';
import type { Item } from '../../core/types';
import { useApi, useBackend, usePerms } from '../../lib/backend';
import { scanSound } from '../../lib/beep';
import { hwScanner, useHardwareScan } from '../../lib/hwScanner';
import { exportInventoryFile, saveInventoryFile } from '../../lib/inventoryFile';
import { kv } from '../../lib/storage';

type CountedLine = InventoryLine & { id: string; itemId: number };
type ScanPrompt = { code: string; item?: Item; create?: boolean; quick: boolean };

export default function InventoryScreen() {
  const { mode, serverUrl, user } = useBackend();
  const { operate } = usePerms();
  if (!user || !operate) return <Redirect href="/" />;
  const storageKey = `pw.inventory:${serverUrl ?? mode}:${user.id}`;
  return <Inventory key={storageKey} storageKey={storageKey} />;
}

function Inventory({ storageKey }: { storageKey: string }) {
  const api = useApi();
  const focused = useIsFocused();
  const [lines, setLines] = useState<CountedLine[]>([]);
  const [savedFiles, setSavedFiles] = useState<string[]>([]);
  const [showFiles, setShowFiles] = useState(false);
  const [ready, setReady] = useState(false);
  const [quick, setQuick] = useState(true);
  const [manual, setManual] = useState('');
  const [prompt, setPrompt] = useState<ScanPrompt | null>(null);
  const [status, setStatus] = useState('');
  const [useCamera, setUseCamera] = useState(Platform.OS !== 'web' && !hwScanner.isTerminal);
  const [permission, requestPermission] = useCameraPermissions();
  const [clearPending, setClearPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState(0);
  const input = useRef<TextInput>(null);
  const list = useRef<FlatList<CountedLine>>(null);
  const queue = useRef(Promise.resolve());
  const writes = useRef(Promise.resolve());
  const blocked = useRef(false);
  const dedup = useRef(new ScanDeduper());
  const lastFrame = useRef<{ code: string; at: number } | null>(null);
  const active = focused && ready && !prompt && !showFiles && !clearPending && !saving;
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    let alive = true;
    Promise.all([kv.get(storageKey), kv.get(storageKey + ':files')]).then(([draft, files]) => {
      if (!alive) return;
      if (draft) setLines(JSON.parse(draft));
      if (files) setSavedFiles(JSON.parse(files));
      setReady(true);
    }).catch(showError);
    scanSound.ready().catch(() => undefined);
    return () => { alive = false; activeRef.current = false; };
  }, [storageKey]);

  useEffect(() => {
    if (!ready) return;
    const draft = JSON.stringify(lines);
    writes.current = writes.current.then(async () => { await kv.set(storageKey, draft); }).catch(showError);
  }, [lines, ready, storageKey]);

  useEffect(() => {
    if (active && lastFrame.current) lastFrame.current.at = Date.now();
    dedup.current.reset();
    if (active && !useCamera) input.current?.focus();
  }, [active, useCamera]);

  const canAskForCamera = !!permission?.canAskAgain && !permission.granted;
  useEffect(() => {
    if (active && useCamera && canAskForCamera) {
      requestPermission().catch(showError);
    }
  }, [active, useCamera, canAskForCamera, requestPermission]);

  useHardwareScan(active, (code) => submit(code, 'hardware'));

  function add(item: Item, code: string, qty: number, accumulate: boolean) {
    const newLine = { id: randomUUID(), itemId: item.id, sku: item.sku, name: item.name, barcode: item.barcode ?? code, unit: item.unit, qty };
    setLines((current) => {
      const match = accumulate ? current.find((line) => line.itemId === item.id) : undefined;
      if (match) return current.map((line) => line === match ? { ...line, qty: line.qty + qty } : line);
      return [newLine, ...current];
    });
    list.current?.scrollToOffset({ offset: 0, animated: false });
    setStatus(`Добавлено: ${item.name} · ${formatQty(qty)} ${item.unit}`);
    scanSound.play('ok');
  }

  function submit(raw: string, source: ScanSource) {
    const code = cleanScan(raw);
    if (!activeRef.current || blocked.current || !code || !dedup.current.accept(code, source)) return;
    setPending((count) => count + 1);
    queue.current = queue.current.then(async () => {
      if (!activeRef.current || blocked.current) return;
      const result = await api.resolveScan(code);
      if (!activeRef.current || blocked.current) return;
      if (result.type === 'item' && quick) {
        add(result.item, code, 1, true);
      } else if (result.type === 'item' || result.type === 'none') {
        blocked.current = true;
        setPrompt({ code, item: result.type === 'item' ? result.item : undefined, quick });
        if (result.type === 'none') scanSound.play('error');
      } else {
        setStatus('Это код места хранения. Отсканируйте штрихкод товара.');
        scanSound.play('error');
      }
    }).catch((error: unknown) => {
      if (activeRef.current) showError(error);
    }).finally(() => setPending((count) => count - 1));
  }

  function cameraScan(raw: string) {
    const code = cleanScan(raw);
    if (!activeRef.current || !code) return;
    const now = Date.now();
    const previous = lastFrame.current;
    lastFrame.current = { code, at: now };
    // Камера сообщает о том же ШК многократно, пока он остаётся в кадре.
    if (previous?.code === code && now - previous.at < 1200) return;
    submit(code, 'camera');
  }

  function closePrompt() {
    blocked.current = false;
    setPrompt(null);
  }

  function clear() {
    blocked.current = true;
    setClearPending(true);
  }

  async function save() {
    if (blocked.current) return;
    blocked.current = true;
    setSaving(true);
    try {
      const name = `Инвентаризация-${new Date().toISOString().replace(/[:.]/g, '-')}.xlsx`;
      await saveInventoryFile(name, lines);
      const files = [name, ...savedFiles];
      await kv.set(storageKey + ':files', JSON.stringify(files));
      setSavedFiles(files);
      setStatus(`Сохранено: ${name}`);
    } catch (error) {
      showError(error);
    } finally {
      blocked.current = false;
      setSaving(false);
    }
  }

  if (showFiles) {
    return (
      <FlatList style={s.screen} contentContainerStyle={s.content} data={savedFiles}
        ListHeaderComponent={<Button title="К пересчёту" variant="secondary" onPress={() => setShowFiles(false)} />}
        keyExtractor={(name) => name}
        renderItem={({ item: name }) => <Button title={name} onPress={() => exportInventoryFile(name).catch(showError)} />} />
    );
  }

  return (
    <View style={[s.screen, { padding: 12, gap: 8 }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ color: colors.text, flex: 1 }}>Быстрый режим: 1 скан = 1 единица</Text>
        <Switch accessibilityLabel="Быстрый режим" value={quick} onValueChange={setQuick} disabled={pending > 0 || !active} />
      </View>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <TextInput ref={input} style={[s.input, { flex: 1, minWidth: 0 }]}
          value={manual} onChangeText={setManual} editable={active}
          showSoftInputOnFocus={!hwScanner.isTerminal} autoCapitalize="none" autoCorrect={false}
          submitBehavior="submit" placeholder="Код товара или ввод со сканера"
          onSubmitEditing={({ nativeEvent }) => { submit(nativeEvent.text, 'input'); setManual(''); }} />
        <Button title={useCamera ? 'Выключить камеру' : 'Камера'} variant="secondary" onPress={() => setUseCamera(!useCamera)} />
      </View>
      {active && useCamera && (permission?.granted ? (
        <CameraView style={{ height: 140 }} facing="back"
          barcodeScannerSettings={{ barcodeTypes: ['qr', 'datamatrix', 'ean13', 'ean8', 'code128', 'code39', 'upc_a', 'upc_e', 'itf14'] }}
          onBarcodeScanned={({ data }) => cameraScan(data)} />
      ) : <Button title="Разрешить камеру" onPress={() => requestPermission().catch(showError)} />)}
      {status ? <Muted>{status}</Muted> : null}
      {prompt && !prompt.item && !prompt.create ? (
        <Card>
          <Text style={{ color: colors.text }}>Штрихкод {prompt.code} отсутствует в базе. Завести номенклатуру?</Text>
          <Button title="Завести товар" onPress={() => setPrompt({ ...prompt, create: true })} />
          <Button title="Пропустить" variant="ghost" onPress={closePrompt} />
        </Card>
      ) : null}
      {clearPending ? (
        <Card>
          <Text style={{ color: colors.text }}>Удалить все строки текущей инвентаризации?</Text>
          <Button title="Очистить список" variant="danger" onPress={() => {
            setLines([]);
            setManual('');
            setStatus('Список очищен');
            blocked.current = false;
            setClearPending(false);
          }} />
          <Button title="Отмена" variant="ghost" onPress={() => {
            blocked.current = false;
            setClearPending(false);
          }} />
        </Card>
      ) : null}
      <FlatList ref={list} data={lines} style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<Empty text={ready ? 'Строк пока нет. Отсканируйте товар.' : 'Загрузка инвентаризации…'} />}
        keyExtractor={(line) => line.id}
        renderItem={({ item }) => (
          <View style={[s.card, { flexDirection: 'row', gap: 8, alignItems: 'center' }]}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontWeight: '600' }}>{item.name}</Text>
              <Muted>{[item.sku, item.barcode].filter(Boolean).join(' · ')}</Muted>
              <Text style={{ color: colors.text }}>{formatQty(item.qty)} {item.unit}</Text>
            </View>
            <Button title="Удалить" variant="danger" disabled={!active || pending > 0}
              onPress={() => setLines((current) => current.filter((line) => line.id !== item.id))} />
          </View>
        )} />
      <Button title="Сохранить инвентаризацию" variant="success" onPress={save}
        busy={saving} disabled={!lines.length || !active || pending > 0} />
      <Button title="Очистить" variant="danger" onPress={clear} disabled={!lines.length || !active || pending > 0} />
      {savedFiles.length > 0 ? <Button title="Выгрузить Excel" variant="secondary" disabled={!active || pending > 0}
        onPress={() => setShowFiles(true)} /> : null}
      <QtyPrompt visible={!!prompt?.item} title={prompt?.item?.name ?? ''} unit={prompt?.item?.unit}
        onClose={closePrompt} onSubmit={(qty) => {
          if (prompt?.item) add(prompt.item, prompt.code, qty, false);
          closePrompt();
        }} />
      <ItemPicker visible={!!prompt?.create} newBarcode={prompt?.code} scanDestination="инвентаризацию"
        allowCreate={false} onClose={closePrompt} onPick={(item) => {
          if (!prompt) return;
          if (prompt.quick) {
            add(item, prompt.code, 1, true);
            closePrompt();
          } else {
            setPrompt({ ...prompt, item, create: false });
          }
        }} />
    </View>
  );
}
