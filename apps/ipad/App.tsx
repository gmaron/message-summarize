import { StatusBar } from 'expo-status-bar'
import { useEffect, useRef, useState } from 'react'
import { AppState, Pressable, SafeAreaView, ScrollView, StyleSheet, Text, View } from 'react-native'
import { probeBaileys } from './spike/baileys-probe'
import { fixtureDigest } from './spike/fixture-digest'
import { QrCode } from './spike/qr-code'
import { checkQueue } from './spike/queue-check'
import { forgetSession, type SessionStatus, startSession, type WhatsAppSession } from './spike/whatsapp-session'

// Spike screen, not the product: the strings stay here until the app gets its translation files.
const PHASES: Record<SessionStatus['phase'], string> = {
  idle: 'Sin conectar',
  connecting: 'Conectando…',
  qr: 'Escaneá el código desde el teléfono de prueba: WhatsApp › Dispositivos vinculados › Vincular un dispositivo',
  draining: 'Conectado, recibiendo lo pendiente…',
  synced: 'Al día: WhatsApp entregó todo lo pendiente',
  closed: 'Desconectado',
  'logged-out': 'El teléfono desvinculó este dispositivo; la sesión se borró',
}

function seconds(from?: number, to?: number): string {
  return from && to ? `${((to - from) / 1000).toFixed(1)} s` : '…'
}

export default function App() {
  const [parts] = useState(() => fixtureDigest())
  const [probe, setProbe] = useState<string[]>([])
  const [status, setStatus] = useState<SessionStatus | undefined>()
  const session = useRef<WhatsAppSession | undefined>(undefined)

  const runProbe = () => {
    try {
      setProbe(probeBaileys())
    } catch (e) {
      setProbe([`Error: ${(e as Error).message}`])
    }
  }
  const sync = () => {
    session.current?.stop()
    session.current = startSession(setStatus)
  }
  const disconnect = () => {
    session.current?.stop()
    session.current = undefined
    setStatus((s) => (s ? { ...s, phase: 'closed' } : s))
  }
  const forget = () => {
    disconnect()
    forgetSession()
    setStatus(undefined)
  }

  // Sync on open: the session lives while the app is in front, as the plan says.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') return
      session.current?.stop()
      session.current = undefined
      setStatus((s) => (s ? { ...s, phase: 'closed' } : s))
    })
    return () => sub.remove()
  }, [])

  const queue = status ? checkQueue(status.numbers) : undefined

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>WhatsApp de prueba</Text>
        <Text style={styles.body}>{PHASES[status?.phase ?? 'idle']}</Text>
        {status?.detail ? <Text style={styles.mono}>{status.detail}</Text> : null}
        {status?.phase === 'qr' && status.qr ? <QrCode value={status.qr} size={360} /> : null}
        <View style={styles.row}>
          <Pressable style={styles.button} onPress={sync}>
            <Text style={styles.buttonText}>Sincronizar</Text>
          </Pressable>
          <Pressable style={styles.secondary} onPress={disconnect}>
            <Text>Desconectar</Text>
          </Pressable>
          <Pressable style={styles.secondary} onPress={forget}>
            <Text>Borrar sesión</Text>
          </Pressable>
        </View>
        {status ? (
          <View style={styles.card}>
            <Text style={styles.body}>
              {status.messages} mensajes nuevos en {status.chats} chats · al día en{' '}
              {seconds(status.startedAt, status.syncedAt)}
            </Text>
            {queue && queue.highest > 0 ? (
              <Text style={styles.body}>
                Prueba de cola: llegaron {queue.received} de {queue.highest}.{' '}
                {queue.missing.length === 0
                  ? 'No falta ninguno.'
                  : `Faltan ${queue.missing.length}: ${queue.missing.slice(0, 30).join(', ')}`}
              </Text>
            ) : null}
          </View>
        ) : null}

        <Text style={styles.title}>Digest de ejemplo, con el core del repo</Text>
        {parts.map((part) => (
          <View key={part} style={styles.bubble}>
            <Text style={styles.message}>{part}</Text>
          </View>
        ))}
        <Pressable style={styles.secondary} onPress={runProbe}>
          <Text>Probar Baileys en Hermes</Text>
        </Pressable>
        {probe.map((line) => (
          <Text key={line} style={styles.mono}>
            {line}
          </Text>
        ))}
      </ScrollView>
      <StatusBar style="auto" />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f4f1ea' },
  content: { padding: 24, gap: 16 },
  title: { fontSize: 22, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 16, lineHeight: 22 },
  row: { flexDirection: 'row', gap: 12, flexWrap: 'wrap' },
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 14, gap: 8 },
  bubble: { backgroundColor: '#dcf8c6', borderRadius: 12, padding: 14, alignSelf: 'flex-start', maxWidth: 640 },
  message: { fontSize: 16, lineHeight: 22 },
  button: { backgroundColor: '#1f6f50', borderRadius: 10, padding: 14 },
  secondary: { backgroundColor: '#e6e1d6', borderRadius: 10, padding: 14 },
  buttonText: { color: '#fff', fontWeight: '600' },
  mono: { fontFamily: 'Menlo', fontSize: 13 },
})
