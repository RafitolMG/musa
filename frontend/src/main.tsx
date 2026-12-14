import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { AppProviders } from './app/providers'
import { AppRouter } from './app/router'
import { ErrorBoundary } from './app/ErrorBoundary'
import { BackButtonHandler } from './app/BackButtonHandler'
import { i18nReady } from './shared/i18n'
import './shared/lib/voice'

void i18nReady.then(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <AppProviders>
        <ErrorBoundary>
          <BackButtonHandler />
          <AppRouter />
        </ErrorBoundary>
      </AppProviders>
    </StrictMode>,
  ),
)
