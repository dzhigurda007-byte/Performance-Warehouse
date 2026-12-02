import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { inventoryExcel, type InventoryLine } from '../core/inventoryExcel';

const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function saveInventoryFile(name: string, lines: InventoryLine[]) {
  const bytes = inventoryExcel(lines);
  const folder = new Directory(Paths.document, 'inventory');
  folder.create({ idempotent: true });
  const file = new File(folder, name);
  file.create();
  file.write(bytes);
}

export async function exportInventoryFile(name: string) {
  const file = new File(Paths.document, 'inventory', name);
  if (!file.exists) throw new Error('Файл инвентаризации отсутствует на устройстве');
  if (!(await Sharing.isAvailableAsync())) throw new Error('На устройстве недоступна выгрузка файлов');
  await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: name, UTI: 'org.openxmlformats.spreadsheetml.sheet' });
}
