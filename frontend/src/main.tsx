import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import './styles/tokens.css'
import './styles/global.css'
import App from './App.tsx'
import { AuthProvider } from './auth/AuthProvider.tsx'
import { LoginPromptProvider } from './loginPrompt/LoginPromptProvider.tsx'
import { MaintenanceProvider } from './maintenance/MaintenanceProvider.tsx'
import { installStaleChunkReload } from './staleChunkReload.ts'

installStaleChunkReload()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <MaintenanceProvider>
        <AuthProvider>
          <LoginPromptProvider>
            <App />
          </LoginPromptProvider>
        </AuthProvider>
      </MaintenanceProvider>
    </BrowserRouter>
  </StrictMode>,
)
