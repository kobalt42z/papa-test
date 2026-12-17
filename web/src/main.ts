import { mount } from 'svelte';
import './app.css';
import { loadConfig } from './lib/config';
import App from './App.svelte';

await loadConfig();
mount(App, { target: document.body });
