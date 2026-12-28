import '../../browserCompatibility.js';
import {createApp} from 'vue';
import '../../theme-tokens.css';
import './guestPage.css';
import Guest from './Guest.vue';

const system = window.matchMedia('(prefers-color-scheme: dark)');
function theme() {
  document.documentElement.classList.toggle('dark', system.matches);
  document.documentElement.style.colorScheme = system.matches ? 'dark' : 'light';
}
theme();
system.addEventListener('change', theme);
createApp(Guest).mount('#app');
