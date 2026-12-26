<script lang="ts">
import App from "./App.svelte";
import ErrorBoundary from "./components/ErrorBoundary.svelte";
import UpdateLock from "./updates/UpdateLock.svelte";
</script>

<ErrorBoundary>
  <App />
</ErrorBoundary>
<UpdateLock />
