import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { Pairing } from './Pairing'
import './styles.css'

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <Pairing><App /></Pairing>
    </React.StrictMode>,
  )
}
