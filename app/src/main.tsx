import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/geist-sans/400.css'
import '@fontsource/geist-sans/500.css'
import '@fontsource/instrument-serif/400-italic.css'
import './index.css'
import App from './App'
import { initTelegram } from './lib/telegram'
import { initInstall } from './lib/install'

initTelegram()
initInstall()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
