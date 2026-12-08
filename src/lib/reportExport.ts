/**
 * Exportación compartida de reportes a Excel (.xlsx) y PDF.
 * Ambos formatos usan la misma definición de columnas para que el archivo
 * descargado coincida exactamente con lo que se ve en pantalla.
 */

export type ReportAlignment = 'left' | 'right' | 'center';

export type ReportCell = string | number | null | undefined;

export type ReportColumn = {
  header: string;
  /** Ancho de la columna en Excel (caracteres). */
  excelWidth?: number;
  /** Ancho fijo de la columna en el PDF (mm). Si se omite, se reparte el espacio. */
  pdfWidth?: number;
  align?: ReportAlignment;
  /** Muestra el signo + en cantidades positivas. */
  signed?: boolean;
  /** Color del texto en el PDF (por ejemplo para el estado). */
  textColor?: (value: ReportCell) => [number, number, number] | undefined;
};

export type ReportMetaItem = { label: string; value: string };
export type ReportSummaryItem = { label: string; value: string };

export type ReportDefinition = {
  /** Nombre base del archivo, sin extensión. */
  fileName: string;
  title: string;
  subtitle?: string;
  meta?: ReportMetaItem[];
  summary?: ReportSummaryItem[];
  notes?: string[];
  columns: ReportColumn[];
  rows: ReportCell[][];
  sheetName?: string;
};

const numberFormat = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 2 });
const compactNumberFormat = new Intl.NumberFormat('es-MX');

const formatNumericCell = (value: number, signed?: boolean) => {
  if (signed && value > 0) return `+${numberFormat.format(value)}`;
  return numberFormat.format(value);
};

const formatPdfCell = (value: ReportCell, column: ReportColumn) => {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number') return formatNumericCell(value, column.signed);
  return String(value);
};

const generatedAt = () => new Date().toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' });

export const buildReportFileName = (base: string, extension: 'xlsx' | 'pdf') => {
  const slug = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'reporte';
  const date = new Date().toISOString().slice(0, 10);
  return `${slug}_${date}.${extension}`;
};

/* ------------------------------------------------------------------ */
/* Excel                                                              */
/* ------------------------------------------------------------------ */

export async function downloadReportExcel(report: ReportDefinition) {
  const XLSX = await import('xlsx');
  const columnCount = report.columns.length;
  const rows: (string | number)[][] = [];

  rows.push([report.title]);
  if (report.subtitle) rows.push([report.subtitle]);
  rows.push([]);
  (report.meta ?? []).forEach(item => rows.push([`${item.label}:`, item.value]));
  if (report.summary?.length) {
    rows.push([]);
    rows.push(['Resumen']);
    report.summary.forEach(item => rows.push([item.label, item.value]));
  }
  rows.push([]);

  const headerRowIndex = rows.length;
  rows.push(report.columns.map(column => column.header));
  report.rows.forEach(row => {
    const cells: (string | number)[] = [];
    for (let index = 0; index < columnCount; index += 1) {
      const value = row[index];
      cells.push(value === null || value === undefined ? '' : value);
    }
    rows.push(cells);
  });
  if (report.notes?.length) {
    rows.push([]);
    report.notes.forEach(note => rows.push([note]));
  }

  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  const lastColumn = XLSX.utils.encode_col(columnCount - 1);
  const merges: { s: { r: number; c: number }; e: { r: number; c: number } }[] = [];
  if (columnCount > 1) {
    merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: columnCount - 1 } });
    if (report.subtitle) merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: columnCount - 1 } });
  }
  worksheet['!merges'] = merges;
  worksheet['!cols'] = report.columns.map(column => ({ wch: Math.max(12, column.excelWidth ?? 18) }));
  worksheet['!rows'] = [{ hpt: 24 }];
  worksheet['!autofilter'] = {
    ref: `${XLSX.utils.encode_cell({ r: headerRowIndex, c: 0 })}:${lastColumn}${rows.length}`,
  };

  // Formato numérico de las cantidades para que Excel las trate como números.
  report.rows.forEach((row, rowIndex) => {
    report.columns.forEach((column, columnIndex) => {
      const value = row[columnIndex];
      if (typeof value !== 'number') return;
      const cell = worksheet[XLSX.utils.encode_cell({ r: headerRowIndex + 1 + rowIndex, c: columnIndex })];
      if (!cell) return;
      cell.z = column.signed ? '+#,##0.##;-#,##0.##;0' : '#,##0.##';
    });
  });

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, (report.sheetName ?? 'Reporte').slice(0, 31));
  XLSX.writeFile(workbook, buildReportFileName(report.fileName, 'xlsx'));
}

/* ------------------------------------------------------------------ */
/* PDF                                                                */
/* ------------------------------------------------------------------ */

export async function downloadReportPdf(report: ReportDefinition) {
  const [{ jsPDF }, { default: autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);

  const document = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageWidth = document.internal.pageSize.getWidth();
  const pageHeight = document.internal.pageSize.getHeight();
  const margin = 12;
  const usableWidth = pageWidth - margin * 2;
  const stamp = generatedAt();

  const drawPageHeader = () => {
    document.setFillColor(79, 70, 229);
    document.rect(0, 0, pageWidth, 17, 'F');
    document.setTextColor(255, 255, 255);
    document.setFont('helvetica', 'bold');
    document.setFontSize(13);
    document.text(report.title, margin, 9);
    document.setFont('helvetica', 'normal');
    document.setFontSize(8);
    if (report.subtitle) document.text(report.subtitle, margin, 13.6);
    document.text(`Generado: ${stamp}`, pageWidth - margin, 13.6, { align: 'right' });
  };

  drawPageHeader();

  let cursorY = 23;
  document.setTextColor(71, 85, 105);
  document.setFont('helvetica', 'normal');
  document.setFontSize(8.5);
  if (report.meta?.length) {
    const metaLine = report.meta.map(item => `${item.label}: ${item.value}`).join('   ·   ');
    const lines = document.splitTextToSize(metaLine, usableWidth) as string[];
    lines.forEach(line => {
      document.text(line, margin, cursorY);
      cursorY += 4.6;
    });
  }

  if (report.summary?.length) {
    cursorY += 2;
    const perRow = Math.min(4, report.summary.length);
    const gap = 3;
    const boxWidth = (usableWidth - gap * (perRow - 1)) / perRow;
    const boxHeight = 13;
    report.summary.forEach((item, index) => {
      const rowIndex = Math.floor(index / perRow);
      const columnIndex = index % perRow;
      const x = margin + columnIndex * (boxWidth + gap);
      const y = cursorY + rowIndex * (boxHeight + gap);
      document.setFillColor(248, 250, 252);
      document.setDrawColor(226, 232, 240);
      document.roundedRect(x, y, boxWidth, boxHeight, 1.6, 1.6, 'FD');
      document.setTextColor(100, 116, 139);
      document.setFont('helvetica', 'bold');
      document.setFontSize(6.6);
      document.text(item.label.toUpperCase(), x + 2.5, y + 4.6);
      document.setTextColor(15, 23, 42);
      document.setFontSize(11);
      document.text(item.value, x + 2.5, y + 10.4);
    });
    cursorY += Math.ceil(report.summary.length / perRow) * (boxHeight + gap) + 1;
  }

  if (report.notes?.length) {
    document.setFont('helvetica', 'normal');
    document.setFontSize(7);
    document.setTextColor(100, 116, 139);
    document.setFont('helvetica', 'bold');
    document.setFontSize(6.6);
    document.text('NOTAS', margin, cursorY);
    document.setFont('helvetica', 'normal');
    document.setFontSize(7);
    cursorY += 3.6;
    report.notes.forEach(note => {
      const lines = document.splitTextToSize(`• ${note}`, usableWidth) as string[];
      lines.forEach(line => {
        document.text(line, margin, cursorY);
        cursorY += 3.4;
      });
    });
    cursorY += 2;
  }

  const columnStyles: Record<number, { cellWidth?: number; halign?: ReportAlignment }> = {};
  const fixedWidth = report.columns.reduce((sum, column) => sum + (column.pdfWidth ?? 0), 0);
  const flexibleCount = report.columns.filter(column => !column.pdfWidth).length;
  const fallbackWidth = flexibleCount > 0
    ? (fixedWidth > 0 ? fixedWidth / (report.columns.length - flexibleCount) : usableWidth / report.columns.length)
    : 0;
  // Se normaliza el ancho para que la tabla siempre ocupe exactamente el área útil.
  const requestedWidths = report.columns.map(column => column.pdfWidth ?? fallbackWidth);
  const requestedTotal = requestedWidths.reduce((sum, width) => sum + width, 0);
  const scale = requestedTotal > 0 ? usableWidth / requestedTotal : 1;
  report.columns.forEach((column, index) => {
    columnStyles[index] = {
      cellWidth: requestedWidths[index] * scale,
      halign: column.align ?? 'left',
    };
  });

  autoTable(document, {
    startY: cursorY,
    margin: { top: 23, left: margin, right: margin, bottom: 16 },
    head: [report.columns.map(column => column.header)],
    body: report.rows.map(row => report.columns.map((column, index) => formatPdfCell(row[index], column))),
    styles: {
      font: 'helvetica',
      fontSize: 7,
      cellPadding: { top: 1.8, right: 2, bottom: 1.8, left: 2 },
      overflow: 'linebreak',
      textColor: [51, 65, 85],
      lineColor: [226, 232, 240],
      lineWidth: 0.1,
    },
    headStyles: {
      fillColor: [79, 70, 229],
      textColor: 255,
      fontStyle: 'bold',
      fontSize: 7,
      cellPadding: { top: 2.4, right: 2, bottom: 2.4, left: 2 },
      halign: 'left',
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles,
    didParseCell: data => {
      if (data.section !== 'body') return;
      const column = report.columns[data.column.index];
      const raw = report.rows[data.row.index]?.[data.column.index];
      const color = column?.textColor?.(raw);
      if (color) {
        data.cell.styles.textColor = color;
        data.cell.styles.fontStyle = 'bold';
      }
    },
    didDrawPage: () => {
      drawPageHeader();
    },
  });

  const totalPages = document.getNumberOfPages();
  for (let page = 1; page <= totalPages; page += 1) {
    document.setPage(page);
    document.setDrawColor(226, 232, 240);
    document.setLineWidth(0.2);
    document.line(margin, pageHeight - 11, pageWidth - margin, pageHeight - 11);
    document.setFont('helvetica', 'normal');
    document.setFontSize(7);
    document.setTextColor(148, 163, 184);
    document.text('Sistema de Inventario PXG Interno', margin, pageHeight - 6.5);
    document.text(`Página ${page} de ${totalPages}`, pageWidth - margin, pageHeight - 6.5, { align: 'right' });
  }

  document.save(buildReportFileName(report.fileName, 'pdf'));
}

export { compactNumberFormat, numberFormat };
