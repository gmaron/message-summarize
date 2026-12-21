import { StatusBar } from 'expo-status-bar'
import { useState } from 'react'
import { Pressable, SafeAreaView, ScrollView, StyleSheet, Text, View } from 'react-native'
import { probeBaileys } from './spike/baileys-probe'
import { fixtureDigest } from './spike/fixture-digest'

// Spike screen, not the product: the strings stay here until the app gets its translation files.
export default function App() {
  const [parts] = useState(() => fixtureDigest())
  const [probe, setProbe] = useState<string[]>([])

  const runProbe = () => {
    try {
      setProbe(probeBaileys())
    } catch (e) {
      setProbe([`Error: ${(e as Error).message}`])
    }
  }

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Spike: digest con el core del repo</Text>
        {parts.map((part) => (
          <View key={part} style={styles.bubble}>
            <Text style={styles.message}>{part}</Text>
          </View>
        ))}
        <Pressable style={styles.button} onPress={runProbe}>
          <Text style={styles.buttonText}>Probar Baileys en Hermes</Text>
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
  title: { fontSize: 22, fontWeight: '600' },
  bubble: { backgroundColor: '#dcf8c6', borderRadius: 12, padding: 14, alignSelf: 'flex-start', maxWidth: 640 },
  message: { fontSize: 16, lineHeight: 22 },
  button: { backgroundColor: '#1f6f50', borderRadius: 10, padding: 14, alignSelf: 'flex-start' },
  buttonText: { color: '#fff', fontWeight: '600' },
  mono: { fontFamily: 'Menlo', fontSize: 13 },
})
