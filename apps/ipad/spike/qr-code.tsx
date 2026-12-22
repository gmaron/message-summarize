/** The linking QR drawn with plain views, so no native module is needed. */

// The core of the qrcode package: the renderers it ships use Node's fs.
import { create } from 'qrcode/lib/core/qrcode'
import { useMemo } from 'react'
import { View } from 'react-native'

export function QrCode({ value, size }: { value: string; size: number }) {
  const rows = useMemo(() => {
    const { modules } = create(value, { errorCorrectionLevel: 'L' })
    return Array.from({ length: modules.size }, (_, r) =>
      Array.from({ length: modules.size }, (_, c) => modules.get(r, c) === 1),
    )
  }, [value])
  const cell = Math.floor(size / (rows.length + 8))
  return (
    <View style={{ backgroundColor: '#fff', padding: cell * 4, alignSelf: 'flex-start' }}>
      {rows.map((row, r) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows of a QR never move.
        <View key={r} style={{ flexDirection: 'row' }}>
          {row.map((dark, c) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the cells of a QR never move.
            <View key={c} style={{ width: cell, height: cell, backgroundColor: dark ? '#000' : '#fff' }} />
          ))}
        </View>
      ))}
    </View>
  )
}
